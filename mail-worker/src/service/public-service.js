import BizError from '../error/biz-error';
import orm from '../entity/orm';
import { v4 as uuidv4 } from 'uuid';
import { and, asc, desc, eq, gt, gte, sql } from 'drizzle-orm';
import saltHashUtils from '../utils/crypto-utils';
import cryptoUtils from '../utils/crypto-utils';
import emailUtils from '../utils/email-utils';
import roleService from './role-service';
import verifyUtils from '../utils/verify-utils';
import { t } from '../i18n/i18n';
import reqUtils from '../utils/req-utils';
import dayjs from 'dayjs';
import { isDel, roleConst } from '../const/entity-const';
import email from '../entity/email';
import userService from './user-service';
import KvConst from '../const/kv-const';
import { invalidatePublicKeyCache } from '../lib/public-key-cache';

const publicService = {

	async emailList(c, params) {

		let { toEmail, content, subject, sendName, sendEmail, startTime, afterEmailId, includeBody, timeSort, num, size, type, isDel } = params

		const skipBody = includeBody === false || includeBody === 'false' || includeBody === 0 || includeBody === '0';
		const selectCols = {
			emailId: email.emailId,
			sendEmail: email.sendEmail,
			sendName: email.name,
			subject: email.subject,
			toEmail: email.toEmail,
			toName: email.toName,
			recipient: email.recipient,
			recipientHeaders: email.recipientHeaders,
			type: email.type,
			createTime: email.createTime,
			isDel: email.isDel,
		};
		if (!skipBody) {
			selectCols.content = email.content;
			selectCols.text = email.text;
		}
		const query = orm(c).select(selectCols).from(email)

		if (!size) {
			size = 20
		}

		if (!num) {
			num = 1
		}

		size = Number(size);
		num = Number(num);

		num = (num - 1) * size;

		let conditions = []
		const hasStartTime = startTime != null && startTime !== '';
		const hasAfterId = afterEmailId != null && afterEmailId !== '';
		let parsedAfterId = null;
		if (hasAfterId) {
			const isValidType = typeof afterEmailId === 'number' || (typeof afterEmailId === 'string' && /^\d+$/.test(afterEmailId.trim()));
			parsedAfterId = Number(afterEmailId);
			if (!isValidType || !Number.isSafeInteger(parsedAfterId) || parsedAfterId < 0) {
				throw new BizError('afterEmailId must be a non-negative integer', 400);
			}
		}
		const hasPositiveAfterId = parsedAfterId !== null && parsedAfterId > 0;
		const isWildcardTo = Boolean(toEmail && /[%_]/.test(toEmail));
		const hasExactTo = Boolean(toEmail && !isWildcardTo);

		if (toEmail) {
			if (isWildcardTo) {
				// 通配 toEmail（如 icloud-%@domain）同时传了有效 afterEmailId 或 startTime 时，
				// 用 SQLite 一元 + 禁掉 to_email 范围扫描，避免扫光全库历史转发记录。
				conditions.push(hasPositiveAfterId || hasStartTime
					? sql`(+${email.toEmail}) COLLATE NOCASE LIKE ${toEmail}`
					: sql`${email.toEmail} COLLATE NOCASE LIKE ${toEmail}`);
			} else {
				conditions.push(sql`${email.toEmail} COLLATE NOCASE = ${toEmail}`);
			}
		}

		if (hasStartTime) {
			// D1 CURRENT_TIMESTAMP 使用 UTC，保持列原样以便使用时间索引。
			const iso = typeof startTime === 'string' ? startTime.replace(' ', 'T') + 'Z' : ''
			const date = new Date(iso)
			if (isNaN(date.getTime()) || date.toISOString().replace('T', ' ').slice(0, 19) !== startTime) {
				throw new BizError('startTime must be UTC YYYY-MM-DD HH:mm:ss', 400)
			}
			conditions.push(gte(email.createTime, startTime))
		}

		if (parsedAfterId !== null) {
			conditions.push(parsedAfterId === 0 && hasStartTime && !hasExactTo
				? sql`+${email.emailId} > ${parsedAfterId}`
				: gt(email.emailId, parsedAfterId));
		}

		if (sendEmail) {
			conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${sendEmail}`)
		}

		if (sendName) {
			conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${sendName}`)
		}

		if (subject) {
			conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${subject}`)
		}

		if (content) {
			conditions.push(sql`${email.content} COLLATE NOCASE LIKE ${content}`)
		}

		if (type || type === 0) {
			conditions.push(eq(email.type, type))
		}

		if (isDel || isDel === 0) {
			conditions.push(eq(email.isDel, isDel))
		}

		if (conditions.length === 1) {
			query.where(...conditions)
		} else if (conditions.length > 1) {
			query.where(and(...conditions))
		}

		// 仅凭 startTime（无精确 toEmail 且无正数 afterEmailId）时，用 +email_id 阻止 SQLite 退化为全表逆序主键扫描
		const preferTimeIndex = hasStartTime && !hasPositiveAfterId && !hasExactTo;
		if (preferTimeIndex) {
			query.orderBy(timeSort === 'asc' ? sql`+${email.emailId} ASC` : sql`+${email.emailId} DESC`);
		} else if (timeSort === 'asc') {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const rows = await query.limit(size).offset(num);
		return rows;

	},

	async addUser(c, params) {
		const { list } = params;

		if (list.length === 0) return;

		for (const emailRow of list) {
			if (!verifyUtils.isEmail(emailRow.email)) {
				throw new BizError(t('notEmail'));
			}

			if (!c.env.domain.includes(emailUtils.getDomain(emailRow.email))) {
				throw new BizError(t('notEmailDomain'));
			}

			const { salt, hash } = await saltHashUtils.hashPassword(
				emailRow.password || cryptoUtils.genRandomPwd()
			);

			emailRow.salt = salt;
			emailRow.hash = hash;
		}


		const activeIp = reqUtils.getIp(c);
		const { os, browser, device } = reqUtils.getUserAgent(c);
		const activeTime = dayjs().format('YYYY-MM-DD HH:mm:ss');

		const roleList = await roleService.roleSelectUse(c);
		const defRole = roleList.find(roleRow => roleRow.isDefault === roleConst.isDefault.OPEN);

		const userList = [];

		for (const emailRow of list) {
			let { email, hash, salt, roleName } = emailRow;
			let type = defRole.roleId;

			if (roleName) {
				const roleRow = roleList.find(role => role.name === roleName);
				type = roleRow ? roleRow.roleId : type;
			}

			const userSql = `INSERT INTO user (email, password, salt, type, os, browser, active_ip, create_ip, device, active_time, create_time)
			VALUES ('${email}', '${hash}', '${salt}', '${type}', '${os}', '${browser}', '${activeIp}', '${activeIp}', '${device}', '${activeTime}', '${activeTime}')`

			const accountSql = `INSERT INTO account (email, name, user_id)
			VALUES ('${email}', '${emailUtils.getName(email)}', 0);`;

			userList.push(c.env.db.prepare(userSql));
			userList.push(c.env.db.prepare(accountSql));

		}

		userList.push(c.env.db.prepare(`UPDATE account SET user_id = (SELECT user_id FROM user WHERE user.email = account.email) WHERE user_id = 0;`))

		try {
			await c.env.db.batch(userList);
		} catch (e) {
			if(e.message.includes('SQLITE_CONSTRAINT')) {
				throw new BizError(t('emailExistDatabase'))
			} else {
				throw e
			}
		}

	},

	async genToken(c, params) {

		await this.verifyUser(c, params)

		const uuid = uuidv4();

		await c.env.kv.put(KvConst.PUBLIC_KEY, uuid);
		invalidatePublicKeyCache(c.env.kv);

		return {token: uuid}
	},

	async verifyUser(c, params) {

		const { email, password } = params

		const userRow = await userService.selectByEmailIncludeDel(c, email);

		if (email !== c.env.admin) {
			throw new BizError(t('notAdmin'));
		}

		if (!userRow || userRow.isDel === isDel.DELETE) {
			throw new BizError(t('notExistUser'));
		}

		if (!await cryptoUtils.verifyPassword(password, userRow.salt, userRow.password)) {
			throw new BizError(t('IncorrectPwd'));
		}
	}

}

export default publicService
