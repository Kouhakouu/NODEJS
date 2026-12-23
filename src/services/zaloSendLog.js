// services/zaloSendLog.js
// Lịch sử gửi tin Zalo kết quả buổi học (bảng ZaloSendLogs), để không gửi trùng cho cùng học sinh + buổi học.
// Trình tự: claimSend (giữ chỗ) -> gọi Zalo -> markSent / markFailed.
// Giữ chỗ là 1 câu INSERT ... ON CONFLICT nên 2 request chạy song song chỉ có 1 request được gửi.
const db = require("../models");
const { ZaloError } = require("./zaloService");

// Dòng "sending" quá lâu nghĩa là server bị ngắt giữa lúc gửi: không rõ tin đã đi chưa
const STALE_SENDING = `INTERVAL '2 minutes'`;
const EFFECTIVE_STATUS = `CASE WHEN "status" = 'sending' AND "updatedAt" < NOW() - ${STALE_SENDING} THEN 'unknown' ELSE "status" END`;

const isMissingTable = (err) => /relation "ZaloSendLogs" does not exist/i.test(err?.message || "");

async function query(sql, replacements) {
    try {
        const [rows] = await db.sequelize.query(sql, { replacements });
        return rows;
    } catch (err) {
        // Thiếu bảng thì dừng hẳn, không gửi: gửi mà không ghi lại được là có thể mất phí 2 lần
        if (isMissingTable(err)) throw new ZaloError("Chưa tạo bảng ZaloSendLogs: chạy node scripts/addZaloOaTokens.js");
        throw err;
    }
}

// Trạng thái gửi của cả buổi học, cho giao diện. Chưa tạo bảng = chưa từng gửi thật.
async function getLessonSendLogs(lessonId) {
    try {
        const [rows] = await db.sequelize.query(
            `SELECT "studentId", ${EFFECTIVE_STATUS} AS "status", "error", "sentAt", "sendCount"
             FROM "ZaloSendLogs" WHERE "lessonId" = :lessonId`,
            { replacements: { lessonId } }
        );
        return rows;
    } catch (err) {
        if (isMissingTable(err)) return [];
        throw err;
    }
}

// Trả về { claimed: true } nếu được phép gửi, ngược lại { claimed: false, status, sentAt }.
// force = quản lý đã xác nhận gửi lại dù đã gửi / không rõ kết quả. Tin đang gửi dở thì force cũng không được.
async function claimSend({ lessonId, studentId, kind, phone, userId, force = false }) {
    const claimed = await query(
        `INSERT INTO "ZaloSendLogs" AS l ("lessonId", "studentId", "status", "kind", "phone", "sentBy")
         VALUES (:lessonId, :studentId, 'sending', :kind, :phone, :userId)
         ON CONFLICT ("lessonId", "studentId") DO UPDATE SET
            "status" = 'sending', "kind" = EXCLUDED."kind", "phone" = EXCLUDED."phone",
            "sentBy" = EXCLUDED."sentBy", "error" = NULL, "updatedAt" = NOW()
         WHERE l."status" = 'failed'
            OR (:force AND (l."status" <> 'sending' OR l."updatedAt" < NOW() - ${STALE_SENDING}))
         RETURNING "id"`,
        { lessonId, studentId, kind, phone, userId: userId ?? null, force }
    );
    if (claimed.length > 0) return { claimed: true };

    const [row] = await query(
        `SELECT ${EFFECTIVE_STATUS} AS "status", "sentAt" FROM "ZaloSendLogs"
         WHERE "lessonId" = :lessonId AND "studentId" = :studentId`,
        { lessonId, studentId }
    );
    return { claimed: false, status: row?.status || "sending", sentAt: row?.sentAt || null };
}

async function markSent({ lessonId, studentId, msgId }) {
    await query(
        `UPDATE "ZaloSendLogs" SET "status" = 'sent', "msgId" = :msgId, "error" = NULL,
            "sentAt" = NOW(), "sendCount" = "sendCount" + 1, "updatedAt" = NOW()
         WHERE "lessonId" = :lessonId AND "studentId" = :studentId`,
        { lessonId, studentId, msgId: msgId ?? null }
    );
}

// uncertain = không rõ Zalo đã nhận tin chưa. Gửi lại bị từ chối nhưng trước đó từng gửi được
// thì vẫn giữ "sent", nếu không lượt gửi cả lớp sau sẽ gửi trùng.
async function markFailed({ lessonId, studentId, error, uncertain }) {
    await query(
        `UPDATE "ZaloSendLogs" SET
            "status" = CASE WHEN :uncertain THEN 'unknown' WHEN "sentAt" IS NOT NULL THEN 'sent' ELSE 'failed' END,
            "error" = :error, "updatedAt" = NOW()
         WHERE "lessonId" = :lessonId AND "studentId" = :studentId`,
        { lessonId, studentId, error: error || null, uncertain: Boolean(uncertain) }
    );
}

module.exports = { getLessonSendLogs, claimSend, markSent, markFailed };
