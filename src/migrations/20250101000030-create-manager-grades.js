'use strict';
// Bảng Manager_Grades: 1 quản lý phụ trách nhiều khối (6, 7, 8, 9...).
// Backfill từ cột cũ Managers.gradeLevel (hỗ trợ cả giá trị đã nhập dạng "6,7").
// Trùng nội dung với scripts/addManagerGrades.js — dùng IF NOT EXISTS / ON CONFLICT
// nên chạy lại nhiều lần vẫn an toàn.
module.exports = {
    up: async (queryInterface) => {
        await queryInterface.sequelize.query(`
            CREATE TABLE IF NOT EXISTS "Manager_Grades" (
                "managerId" INTEGER NOT NULL
                    REFERENCES "Managers"("userId") ON UPDATE CASCADE ON DELETE CASCADE,
                "gradeLevel" VARCHAR(255) NOT NULL,
                PRIMARY KEY ("managerId", "gradeLevel")
            )
        `);

        await queryInterface.sequelize.query(`
            INSERT INTO "Manager_Grades" ("managerId", "gradeLevel")
            SELECT m."userId", BTRIM(g)
            FROM "Managers" m
            CROSS JOIN LATERAL unnest(string_to_array(m."gradeLevel", ',')) AS g
            WHERE m."gradeLevel" IS NOT NULL AND BTRIM(g) <> ''
            ON CONFLICT DO NOTHING
        `);
    },
    down: async (queryInterface) => {
        await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "Manager_Grades"`);
    }
};
