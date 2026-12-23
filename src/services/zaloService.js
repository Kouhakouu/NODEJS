// services/zaloService.js
// Gửi tin ZNS từ Zalo OA tới số điện thoại phụ huynh (Zalo nay gọi là "ZBS Template Message", API không đổi).
// Hướng dẫn đăng ký OA / ZNS / mẫu tin và cấu hình .env: xem ZALO_ZNS.md ở thư mục gốc backend.
//
// ZALO_ZNS_MODE:
//   dry-run (mặc định) : không gọi Zalo, chỉ dựng nội dung tin để xem trước. Dùng khi chưa có tài khoản.
//   development        : gọi Zalo thật với mode "development" — Zalo chỉ cho gửi tới SĐT quản trị viên
//                        của ứng dụng hoặc của OA, nên mọi tin được chuyển tới ZALO_ZNS_TEST_PHONE thay vì phụ huynh.
//   production         : gửi thật tới phụ huynh, mỗi tin thành công bị trừ phí trong tài khoản ZNS.
const db = require("../models");
const { safeStr } = require("../utils/emailHelpers");

const ZNS_SEND_URL = "https://business.openapi.zalo.me/message/template";
const OA_TOKEN_URL = "https://oauth.zaloapp.com/v4/oa/access_token";
const REQUEST_TIMEOUT_MS = 15000;
// Làm mới access token sớm hơn hạn 5 phút để tránh hết hạn giữa lúc gửi
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

class ZaloError extends Error {
    constructor(message, { code, zaloMessage, uncertain = false } = {}) {
        super(message);
        this.name = "ZaloError";
        this.code = code;
        this.zaloMessage = zaloMessage;
        // true = mất kết nối sau khi đã gửi yêu cầu, không rõ Zalo đã gửi tin (và trừ phí) hay chưa
        this.uncertain = uncertain;
    }
}

function getZnsMode() {
    const mode = (process.env.ZALO_ZNS_MODE || "dry-run").trim().toLowerCase();
    return ["production", "development"].includes(mode) ? mode : "dry-run";
}

// ===== Số điện thoại =====
// ZNS nhận số dạng 84xxxxxxxxx. Ô SĐT phụ huynh có thể ghi nhiều số ("0912 345 678 / 0987...")
// nên tách theo dấu phân cách rồi lấy số hợp lệ đầu tiên.
function normalizeVNPhone(raw) {
    if (raw === null || raw === undefined) return null;
    const pieces = String(raw).split(/[,;\/|\n]|\s[-–]\s|\s{2,}/);
    for (const piece of pieces) {
        const digits = piece.replace(/[\s.\-()+]/g, "");
        if (!/^\d+$/.test(digits)) continue;
        if (/^84[1-9]\d{8}$/.test(digits)) return digits;
        if (/^0[1-9]\d{8}$/.test(digits)) return `84${digits.slice(1)}`;
        if (/^[1-9]\d{8}$/.test(digits)) return `84${digits}`; // Excel làm mất số 0 đầu
    }
    return null;
}

// ===== Access token của OA =====
// Access token sống ~25 giờ; refresh token dùng 1 lần, mỗi lần làm mới Zalo trả cặp token mới.
// Lưu cả hai ở bảng ZaloOaTokens (1 dòng id = 1). Khoá dòng (FOR UPDATE) khi làm mới để 2 request
// chạy song song không cùng dùng 1 refresh token (request sau sẽ bị Zalo từ chối và mất token).
let tokenCache = null; // { accessToken, expiresAt(ms) } trong bộ nhớ của instance hiện tại

function isFresh(accessToken, expiresAt) {
    return Boolean(accessToken) && expiresAt && new Date(expiresAt).getTime() - Date.now() > TOKEN_REFRESH_MARGIN_MS;
}

async function requestNewOaToken(refreshToken) {
    const appId = process.env.ZALO_APP_ID;
    const secretKey = process.env.ZALO_APP_SECRET;
    if (!appId || !secretKey) {
        throw new ZaloError("Chưa cấu hình ZALO_APP_ID / ZALO_APP_SECRET trong .env");
    }

    let res;
    try {
        res = await fetch(OA_TOKEN_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                secret_key: secretKey,
            },
            body: new URLSearchParams({
                refresh_token: refreshToken,
                app_id: appId,
                grant_type: "refresh_token",
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (err) {
        throw new ZaloError(`Không kết nối được tới Zalo để làm mới token: ${err.message}`);
    }

    const data = await res.json().catch(() => ({}));
    if (!data.access_token || !data.refresh_token) {
        throw new ZaloError(
            "Zalo từ chối làm mới token OA. Refresh token có thể đã hết hạn (3 tháng) hoặc đã bị dùng: "
            + "lấy refresh token mới theo hướng dẫn trong ZALO_ZNS.md.",
            { code: data.error, zaloMessage: data.error_description || data.error_name || data.message }
        );
    }
    return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000),
    };
}

// staleToken: access token vừa bị Zalo báo không hợp lệ -> buộc làm mới (trừ khi instance khác đã làm mới rồi)
async function getOaAccessToken({ staleToken = null } = {}) {
    if (!staleToken && tokenCache && isFresh(tokenCache.accessToken, tokenCache.expiresAt)) {
        return tokenCache.accessToken;
    }

    try {
        return await db.sequelize.transaction(async (transaction) => {
            const [rows] = await db.sequelize.query(
                `SELECT "accessToken", "refreshToken", "accessTokenExpiresAt" FROM "ZaloOaTokens" WHERE "id" = 1 FOR UPDATE`,
                { transaction }
            );
            const row = rows[0];

            if (row && row.accessToken !== staleToken && isFresh(row.accessToken, row.accessTokenExpiresAt)) {
                tokenCache = { accessToken: row.accessToken, expiresAt: new Date(row.accessTokenExpiresAt).getTime() };
                return row.accessToken;
            }

            // Lần đầu (bảng chưa có dòng) thì lấy refresh token ban đầu trong .env
            const refreshToken = row?.refreshToken || process.env.ZALO_OA_REFRESH_TOKEN;
            if (!refreshToken) {
                throw new ZaloError("Chưa có refresh token của Zalo OA: đặt ZALO_OA_REFRESH_TOKEN trong .env (xem ZALO_ZNS.md).");
            }

            const fresh = await requestNewOaToken(refreshToken);
            await db.sequelize.query(
                `INSERT INTO "ZaloOaTokens" ("id", "accessToken", "refreshToken", "accessTokenExpiresAt", "updatedAt")
                 VALUES (1, :accessToken, :refreshToken, :expiresAt, NOW())
                 ON CONFLICT ("id") DO UPDATE SET
                    "accessToken" = EXCLUDED."accessToken",
                    "refreshToken" = EXCLUDED."refreshToken",
                    "accessTokenExpiresAt" = EXCLUDED."accessTokenExpiresAt",
                    "updatedAt" = NOW()`,
                { replacements: fresh, transaction }
            );
            tokenCache = { accessToken: fresh.accessToken, expiresAt: fresh.expiresAt.getTime() };
            return fresh.accessToken;
        });
    } catch (err) {
        if (/relation "ZaloOaTokens" does not exist/i.test(err?.message || "")) {
            throw new ZaloError("Chưa tạo bảng ZaloOaTokens: chạy node scripts/addZaloOaTokens.js");
        }
        throw err;
    }
}

// ===== Gửi ZNS =====
async function postZns(accessToken, body) {
    let res;
    try {
        res = await fetch(ZNS_SEND_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", access_token: accessToken },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (err) {
        // Chưa kết nối được thì chắc chắn chưa gửi; các lỗi khác (hết giờ chờ, đứt kết nối) thì không rõ
        const notSent = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(err.cause?.code);
        throw new ZaloError(`Không kết nối được tới Zalo: ${err.message}`, { uncertain: !notSent });
    }
    const data = await res.json().catch(() => null);
    if (!data) throw new ZaloError(`Zalo trả về phản hồi không đọc được (HTTP ${res.status})`, { uncertain: true });
    return data;
}

const ZALO_INVALID_TOKEN = -124;

// phone: dạng 84xxxxxxxxx (dùng normalizeVNPhone). Trả về { dryRun, msgId }.
async function sendZnsMessage({ phone, templateId, templateData, trackingId }) {
    const mode = getZnsMode();
    if (mode === "dry-run") return { dryRun: true, msgId: null };
    if (!templateId) throw new ZaloError("Chưa cấu hình ID mẫu tin ZNS trong .env (xem ZALO_ZNS.md)");

    let recipient = phone;
    if (mode === "development") {
        recipient = normalizeVNPhone(process.env.ZALO_ZNS_TEST_PHONE);
        if (!recipient) {
            throw new ZaloError("Chế độ development cần ZALO_ZNS_TEST_PHONE là SĐT quản trị viên ứng dụng/OA (xem ZALO_ZNS.md)");
        }
    }

    const body = {
        phone: recipient,
        template_id: String(templateId),
        template_data: templateData,
        tracking_id: trackingId,
        ...(mode === "development" ? { mode: "development" } : {}),
    };

    let accessToken = await getOaAccessToken();
    let data = await postZns(accessToken, body);
    if (data.error === ZALO_INVALID_TOKEN) {
        // Token bị thu hồi/hết hạn sớm: làm mới rồi thử lại đúng 1 lần
        accessToken = await getOaAccessToken({ staleToken: accessToken });
        data = await postZns(accessToken, body);
    }
    if (data.error !== 0) {
        throw new ZaloError(data.message || `Zalo báo lỗi ${data.error}`, { code: data.error, zaloMessage: data.message });
    }
    return { dryRun: false, msgId: data.data?.msg_id || null };
}

// Các mã lỗi hay gặp khi gửi qua SĐT, theo bảng mã lỗi của Zalo:
// https://developers.zalo.me/docs/zbs-template-message/bang-ma-loi/
const ZALO_ERROR_TEXT = {
    [ZALO_INVALID_TOKEN]: "Token Zalo OA không hợp lệ, cần lấy lại refresh token (xem ZALO_ZNS.md)",
    "-108": "Số điện thoại phụ huynh không hợp lệ",
    "-118": "Số điện thoại này chưa đăng ký Zalo hoặc tài khoản Zalo bị khoá",
    "-139": "Phụ huynh đã từ chối nhận loại tin này trên Zalo",
    "-140": "Phụ huynh không đủ điều kiện nhận loại tin này theo chính sách của Zalo",
    "-141": "Phụ huynh đã từ chối nhận tin từ Zalo OA",
    "-133": "Zalo không cho gửi loại tin này từ 22 giờ đến 7 giờ sáng, hãy gửi lại vào ban ngày",
    "-115": "Tài khoản ZBS không đủ số dư, cần nạp thêm tiền",
    "-137": "Không trừ được tiền trong tài khoản ZBS, hãy kiểm tra số dư",
    "-144": "OA đã hết hạn mức gửi tin trong ngày, hãy gửi tiếp vào ngày mai",
    "-147": "Mẫu tin đã hết hạn mức gửi trong ngày, hãy gửi tiếp vào ngày mai",
    "-120": "OA chưa mua gói dịch vụ cho phép gửi tin qua API",
    "-135": "OA chưa được xác thực hoặc đang dùng gói miễn phí nên chưa gửi được tin",
    "-136": "Ứng dụng Zalo chưa liên kết với tài khoản ZBS",
    "-138": "Ứng dụng Zalo chưa được cấp quyền gửi tin qua số điện thoại",
    "-109": "ID mẫu tin không đúng, hãy kiểm tra ZALO_ZNS_TEMPLATE_*",
    "-117": "OA hoặc ứng dụng không có quyền dùng mẫu tin này",
    "-131": "Mẫu tin chưa được Zalo duyệt",
    "-127": "Tin thử chỉ gửi được tới quản trị viên, hãy kiểm tra ZALO_ZNS_TEST_PHONE",
};

// Diễn giải lỗi sang tiếng Việt cho quản lý. Mã lạ thì trả nguyên thông báo của Zalo.
function describeZaloError(err) {
    if (!(err instanceof ZaloError)) return "Lỗi không xác định khi gửi Zalo";
    if (err.uncertain) return "Mất kết nối với Zalo, không rõ tin đã gửi được chưa. Hãy hỏi phụ huynh trước khi gửi lại";
    if (err.code === undefined) return err.message;
    return ZALO_ERROR_TEXT[err.code] || `Zalo báo lỗi ${err.code}: ${err.zaloMessage || err.message}`;
}

// ===== Nội dung tin kết quả buổi học =====
// 2 mẫu tin ZNS (đăng ký và được Zalo duyệt riêng, xem ZALO_ZNS.md):
//   graded       : đã có kết quả chấm -> số bài làm được / làm đúng, cuối tin nhắc xem chi tiết qua email
//   notSubmitted : chưa có kết quả     -> "Con chưa nộp bài tập về nhà"
// Zalo không duyệt mẫu có chữ viết tắt nên nội dung tin ghi "bài tập về nhà", không ghi "BTVN".
// Điều kiện "chưa nộp" giống hệt mail kết quả (managerController.sendLessonResultsEmails)
// để tin Zalo và mail luôn nói cùng một điều.
// TODO: trường hợp học sinh học buổi đầu sẽ có mẫu tin riêng (chưa chốt nội dung).

// Độ dài tối đa của tham số, phải khớp với loại tham số khai báo khi đăng ký mẫu trên Zalo
const PARAM_MAX = { student_name: 30, class_name: 30 };

function clip(value, max) {
    const s = String(value);
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function buildLessonResultZns({ studentName, className, lessonDate, perf, totalTaskLength }) {
    const base = {
        student_name: clip(safeStr(studentName, "-"), PARAM_MAX.student_name),
        class_name: clip(safeStr(className, "-"), PARAM_MAX.class_name),
        lesson_date: lessonDate,
    };
    const head = `Kết quả bài tập về nhà buổi ${base.lesson_date}, lớp ${base.class_name}, học sinh ${base.student_name}:`;

    const notSubmitted = !perf || (!perf.doneTask && !perf.totalScore);
    if (notSubmitted) {
        return {
            kind: "notSubmitted",
            templateId: process.env.ZALO_ZNS_TEMPLATE_NOT_SUBMITTED,
            templateData: base,
            previewText: `${head} Con chưa nộp bài tập về nhà.`,
        };
    }

    const doneTask = perf.doneTask ?? 0;
    const templateData = {
        ...base,
        done_task: `${doneTask}/${totalTaskLength ?? 0}`,
        correct_task: `${perf.totalScore ?? 0}/${doneTask}`,
    };
    return {
        kind: "graded",
        templateId: process.env.ZALO_ZNS_TEMPLATE_GRADED,
        templateData,
        previewText: `${head} Số bài làm được: ${templateData.done_task} ý. Số bài làm đúng: ${templateData.correct_task} ý. `
            + "Về chi tiết kết quả bài làm, vui lòng truy cập email.",
    };
}

module.exports = {
    ZaloError,
    getZnsMode,
    normalizeVNPhone,
    sendZnsMessage,
    describeZaloError,
    buildLessonResultZns,
};
