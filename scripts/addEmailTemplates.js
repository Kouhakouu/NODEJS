// Tạo bảng EmailTemplates (template mail kết quả theo công ty) và seed template CMATH
// từ src/views/lesson-result.hbs. Trùng nội dung với migration 20250101000031 — dùng
// IF NOT EXISTS / ON CONFLICT nên chạy lại bao nhiêu lần cũng an toàn
// (DB này không quản lý bằng sequelize-cli db:migrate):
//   node scripts/addEmailTemplates.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/models');
const { CREATE_SQL, SEED_SQL, cmathSeed } = require('../src/migrations/20250101000031-create-email-templates');

async function main() {
    await db.sequelize.query(CREATE_SQL);
    console.log('OK: bảng EmailTemplates');

    await db.sequelize.query(SEED_SQL, { replacements: cmathSeed() });
    const [rows] = await db.sequelize.query(`SELECT id, "companyName" FROM "EmailTemplates" ORDER BY id`);
    rows.forEach(r => console.log(`  #${r.id} ${r.companyName}`));

    await db.sequelize.close();
    console.log('Done.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
