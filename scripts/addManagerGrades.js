// Tạo bảng Manager_Grades (1 quản lý phụ trách nhiều khối) và backfill từ cột cũ
// Managers.gradeLevel. Trùng nội dung với migration 20250101000030 — dùng
// IF NOT EXISTS / ON CONFLICT nên chạy lại bao nhiêu lần cũng an toàn
// (DB này không quản lý bằng sequelize-cli db:migrate):
//   node scripts/addManagerGrades.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/models');

async function main() {
    await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS "Manager_Grades" (
            "managerId" INTEGER NOT NULL
                REFERENCES "Managers"("userId") ON UPDATE CASCADE ON DELETE CASCADE,
            "gradeLevel" VARCHAR(255) NOT NULL,
            PRIMARY KEY ("managerId", "gradeLevel")
        )
    `);
    console.log('OK: bảng Manager_Grades');

    const [rows] = await db.sequelize.query(`
        INSERT INTO "Manager_Grades" ("managerId", "gradeLevel")
        SELECT m."userId", BTRIM(g)
        FROM "Managers" m
        CROSS JOIN LATERAL unnest(string_to_array(m."gradeLevel", ',')) AS g
        WHERE m."gradeLevel" IS NOT NULL AND BTRIM(g) <> ''
        ON CONFLICT DO NOTHING
        RETURNING "managerId", "gradeLevel"
    `);
    console.log(`OK: backfill ${rows.length} dòng khối từ Managers.gradeLevel`);

    const [summary] = await db.sequelize.query(`
        SELECT m."userId", m."fullName", string_agg(mg."gradeLevel", ',' ORDER BY mg."gradeLevel") AS grades
        FROM "Managers" m
        LEFT JOIN "Manager_Grades" mg ON mg."managerId" = m."userId"
        GROUP BY m."userId", m."fullName"
        ORDER BY m."userId"
    `);
    summary.forEach(r => console.log(`  #${r.userId} ${r.fullName}: ${r.grades || '(chưa có khối)'}`));

    await db.sequelize.close();
    console.log('Done.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
