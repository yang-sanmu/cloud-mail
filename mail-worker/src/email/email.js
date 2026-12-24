import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import attService from '../service/att-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import aiService from '../service/ai-service';
import webhookService from '../service/webhook-service';
import { notifyMailWs } from '../websocket/notify';

function extractRecipientHeaders(headers) {
	if (!Array.isArray(headers)) {
		return '';
	}
	const keep = new Set([
		'to',
		'sender',
		'return-path',
		'delivered-to',
		'x-original-to',
		'x-forwarded-to',
		'x-envelope-from',
		'authentication-results',
		'arc-authentication-results',
		'received-spf',
		'x-icloud-hme'
	]);
	const lines = [];
	for (const h of headers) {
		const key = String(h?.key || '').toLowerCase();
		const val = String(h?.value || '').trim();
		if (!key || !val || !keep.has(key)) {
			continue;
		}
		lines.push(`${h.originalKey || key}: ${val}`);
	}
	return lines.join('\n').slice(0, 8192);
}

function normalizeDropSubject(subject) {
	return String(subject || '')
		.replace(/[\u2018\u2019\u02BC\uFF07]/g, "'")
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

function isOpenAiSender(fromLower) {
	return (
		fromLower.endsWith('@openai.com') ||
		fromLower.endsWith('.openai.com') ||
		/_at_(?:[a-z0-9_]+_)?openai_com_[^@]+@icloud\.com$/.test(fromLower)
	);
}

// 绝对保底防线：含 6 位验证码、封号工单号、Plus 开通确认或验证码关键词的标题永不静默丢弃
const NEVER_DROP_SUBJECT_PATTERNS = [
	/(?<!\d)\d{6}(?!\d)/,
	/\[c-[a-z0-9_-]{4,}\]/i,
	/^chatgpt\s*[-–—:：]/i,
	/(?:\b(?:code|otp|verif\w*|passcode)\b|代码|代碼|验证码|驗證碼|コード|認証|検証|코드|인증|код|c[oó]digo|codice|mã|รหัส|رمز)/i
];

const SILENT_DROP_OPENAI_SUBJECTS = new Set([
	'new sign-in to your openai account',
	'your multi-factor authentication settings have been changed',
	'your chatgpt email address was changed',
	"you can't change your email yet",
	"you can't reset your password yet",
	'a new security key or passkey was added to your account',
	'password added',
	'a password was added',
	'已添加密码',
	'パスワードが追加されました',
	'비밀번호가 추가되었습니다',
	'пароль добавлен',
	'se agregó una contraseña',
	'se añadió una contraseña',
	'un mot de passe a été ajouté',
	'ein passwort wurde hinzugefügt',
	'uma senha foi adicionada',
	'password changed',
	'a password was changed',
	'your password was changed',
	'your password has been changed',
	'your openai password was changed',
	'已更改密码',
	'パスワードが変更されました',
	'비밀번호가 변경되었습니다',
	'пароль изменен',
	'пароль изменён'
]);

export function shouldSilentDrop(fromAddress, subject, toEmail, env = {}) {
	if (env?.silent_drop_openai_noise === false || env?.silent_drop_openai_noise === 'false') {
		return false;
	}
	const admin = String(env?.admin || '').trim().toLowerCase();
	const recipient = String(toEmail || '').trim().toLowerCase();
	if (admin && recipient === admin) {
		return false;
	}
	const fromLower = String(fromAddress || '').trim().toLowerCase();
	if (!fromLower) {
		return false;
	}
	const subjectLower = normalizeDropSubject(subject);
	// OpenAI 营销/引导邮件域（含直投及 Apple Hide My Email 改写后的发件人）
	if (fromLower.endsWith('@email.openai.com') || /_at_email_openai_com_[^@]+@icloud\.com$/.test(fromLower)) {
		return !NEVER_DROP_SUBJECT_PATTERNS.some(re => re.test(subjectLower));
	}
	if (!isOpenAiSender(fromLower)) {
		return false;
	}
	if (NEVER_DROP_SUBJECT_PATTERNS.some(re => re.test(subjectLower))) {
		return false;
	}
	// OpenAI 登录/2FA/换绑/改密/Passkey/定时任务等纯通知邮件（不含验证码），静默丢弃避免上游退信触发转发停用
	if (SILENT_DROP_OPENAI_SUBJECTS.has(subjectLower) || subjectLower.startsWith('[task update]')) {
		return true;
	}
	return false;
}

export async function email(message, env, ctx) {

	try {

		const {
			receive,
			tgChatId,
			tgBotStatus,
			forwardStatus,
			forwardEmail,
			webhookStatus,
			webhookUrl,
			webhookRetry,
			webhookSecret,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient,
			blackSubject,
			blackContent,
			blackFrom,
			aiCode,
			aiCodeFilter
		} = await settingService.query({ env });

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}

		const reader = message.raw.getReader();
		const decoder = new TextDecoder();
		let content = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			content += decoder.decode(value, { stream: true });
		}
		content += decoder.decode();

		const email = await PostalMime.parse(content);


		const blockFlag = checkBlock(blackSubject, blackContent, blackFrom, email);

		if (blockFlag) {
			message.setReject('Message rejected');
			return;
		}

		const fromAddress = email.from?.address || '';
		if (shouldSilentDrop(fromAddress, email.subject, message.to, env)) {
			return;
		}

		let account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		if (!account) {
			const baseEmail = emailUtils.getBaseEmail(message.to);
			if (baseEmail && baseEmail !== message.to) {
				account = await accountService.selectByEmailIncludeDel({ env: env }, baseEmail);
			}
		}

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		let userRow = {}

		if (account) {
			 userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if(roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}


		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to)}]
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';
		const code = await aiService.extractCode({ env }, email, { aiCode, aiCodeFilter });
		const finalStatus = account ? emailConst.status.RECEIVE : emailConst.status.NOONE;
		// 仅附件需要先取得 emailId，再上传并公开邮件。
		const hasAttachments = email.attachments.length > 0;

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: fromAddress,
			name: email.from?.name || emailUtils.getName(fromAddress),
			senderEmail: message.from || '',
			subject: email.subject,
			code,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			recipientHeaders: extractRecipientHeaders(email.headers),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			isDel: hasAttachments ? isDel.DELETE : isDel.NORMAL,
			status: hasAttachments ? emailConst.status.SAVING : finalStatus
		};

		const attachments = [];
		const cidAttachments = [];

		for (let item of email.attachments) {
			let attachment = { ...item };
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(attachment.content) + fileUtils.getExtFileName(item.filename);
			attachment.size = item.content.length ?? item.content.byteLength;
			attachments.push(attachment);
			if (attachment.contentId) {
				cidAttachments.push(attachment);
			}
		}

		let emailRow = await emailService.receive({ env }, params, cidAttachments, r2Domain);

		if (hasAttachments) {
			attachments.forEach(attachment => {
				attachment.emailId = emailRow.emailId;
				attachment.userId = emailRow.userId;
				attachment.accountId = emailRow.accountId;
			});

			try {
				await attService.addAtt({ env }, attachments);
			} catch (e) {
				console.error(e);
			}
			emailRow = await emailService.completeReceive({ env }, finalStatus, emailRow.emailId);
		}

		// 有账号才推个人收件箱；无人收件（无 account / userId=0）只推全部邮件。
		notifyMailWs(env, ctx, emailRow);

		if (ruleType === settingConst.ruleType.RULE) {
			if (!emailService.matchForwardRule({
				ruleEmail,
				userEmail: userRow?.email
			})) {
				return;
			}
		}

		//转发到TG
		if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow)
		}

		//转发到其他邮箱
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail) {

			const emails = forwardEmail.split(',');

			await Promise.all(emails.map(async email => {

				try {
					await message.forward(email);
				} catch (e) {
					console.error(`转发邮箱 ${email} 失败：`, e);
				}

			}));

		}

		//转发到 Webhook
		if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
			await webhookService.sendEmail({ env }, emailRow, webhookUrl, webhookRetry, webhookSecret);
		}

	} catch (e) {
		console.error('邮件接收异常: ', e);
		throw e
	}
}

function checkBlock(blackSubjectStr, blackContentStr, blackFromStr, email) {

	const blackFromList = blackFromStr ? blackFromStr.split(',') : []
	const blackContentList = blackContentStr ? blackContentStr.split(',') : []
	const blackSubjectList = blackSubjectStr ? blackSubjectStr.split(',') : []

	for (const blackSubject of blackSubjectList) {
		if (email.subject?.includes(blackSubject)) {
			return true
		}
	}

	for (const blackContent of blackContentList) {
		if (email.html?.includes(blackContent) || email.text?.includes(blackContent)) {
			return true
		}
	}

	for (const blackFrom of blackFromList) {
		if (email.from.address === blackFrom || emailUtils.getDomain(email.from.address) === blackFrom) {
			return true
		}
	}

	return false

}
