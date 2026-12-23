// Tạo 2 bảng cho tính năng gửi Zalo: ZaloOaTokens (token của OA) và ZaloSendLogs (lịch sử gửi,
// để không gửi trùng). Trùng nội dung với migration 20250101000033 và 20250101000035 — dùng IF NOT EXISTS nên chạy lại bao nhiêu lần cũng an toàn
// (DB này không quản lý bằng sequelize-cli db:migrate):
//   node scripts/addZaloOaTokens.js
//
// Nạp refresh token lấy từ API Explorer của Zalo (thay cho token đang lưu, vd khi token cũ đã hết hạn 3 tháng):
//   node scripts/addZaloOaTokens.js --refresh-token=<refresh_token>
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/models');
const { CREATE_SQL } = require('../src/migrations/20250101000033-create-zalo-oa-tokens');
const { CREATE_SQL: CREATE_LOGS_SQL } = require('../src/migrations/20250101000035-create-zalo-send-logs');

async function main() {
    await db.sequelize.query(CREATE_SQL);
    console.log('OK: bảng ZaloOaTokens');
    await db.sequelize.query(CREATE_LOGS_SQL);
    console.log('OK: bảng ZaloSendLogs');

    const arg = process.argv.find(a => a.startsWith('--refresh-token='));
    if (arg) {
        const refreshToken = arg.slice('--refresh-token='.length).trim();
        if (!refreshToken) throw new Error('Refresh token rỗng');
        // Xoá access token cũ để lần gửi tới tự làm mới bằng refresh token này
        await db.sequelize.query(
            `INSERT INTO "ZaloOaTokens" ("id", "accessToken", "refreshToken", "accessTokenExpiresAt", "updatedAt")
             VALUES (1, NULL, :refreshToken, NULL, NOW())
             ON CONFLICT ("id") DO UPDATE SET
                "accessToken" = NULL, "refreshToken" = :refreshToken,
                "accessTokenExpiresAt" = NULL, "updatedAt" = NOW()`,
            { replacements: { refreshToken } }
        );
        console.log('OK: đã lưu refresh token mới');
    }

    await db.sequelize.close();
    console.log('Done.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
