'use strict';
// 1) Nới các cột VARCHAR(255) dễ tràn sang TEXT:
//    - Lessons.lessonContent, Lessons.homeworkList: nội dung buổi dài hoặc > ~33 bài BTVN ("Bài 1,Bài 2,...")
//      vượt 255 ký tự → lỗi 500 "value too long" khi tạo/sửa buổi học.
//    - Documents.fileUrl / publicId, Lesson_Students.gradedFileUrl / gradedFilePublicId:
//      URL Cloudinary chứa tên file gốc; tên file dài → vượt 255 sau khi đã upload xong (file mồ côi).
//    VARCHAR → TEXT tương thích nhị phân trong Postgres: không ghi lại bảng, chỉ khoá trong tích tắc.
//
// 2) Xoá kết quả BTVN trùng cho cùng (buổi, học sinh) — do bấm Lưu 2 lần cùng lúc. Giữ bản MỚI NHẤT
//    (id lớn nhất), đúng bản mà mail kết quả đang dùng. Từ nay code lưu điểm khoá theo cặp
//    (utils/performanceLock.js) nên không phát sinh thêm.
//
// 3) UNIQUE("studentPerformanceId") trên 2 bảng trung gian: mỗi kết quả thuộc đúng 1 buổi và 1 học sinh.
//
// Chạy lại nhiều lần vẫn an toàn (IF NOT EXISTS, ALTER TYPE TEXT khi đã là TEXT không làm gì).
// DB hiện KHÔNG quản lý bằng sequelize-cli db:migrate (SequelizeMeta trống) → chạy bằng:
//   node scripts/fixTextColumnsAndPerformanceDedupe.js --dry-run   (chạy thử rồi ROLLBACK)
//   node scripts/fixTextColumnsAndPerformanceDedupe.js             (áp dụng thật)

const TEXT_COLUMNS = [
    ['Lessons', 'lessonContent'],
    ['Lessons', 'homeworkList'],
    ['Documents', 'fileUrl'],
    ['Documents', 'publicId'],
    ['Lesson_Students', 'gradedFileUrl'],
    ['Lesson_Students', 'gradedFilePublicId'],
];

// Bản ghi kết quả có cùng (lessonId, studentId) với 1 bản ghi id lớn hơn → là bản cũ, cần xoá.
// Xoá ở StudentPerformances; 2 bảng trung gian tự xoá theo ON DELETE CASCADE.
const DUPLICATE_IDS_SQL = `
    SELECT sp_old.id
    FROM "StudentPerformance_Lessons" l_old
    JOIN "StudentPerformance_Students" s_old ON s_old."studentPerformanceId" = l_old."studentPerformanceId"
    JOIN "StudentPerformances" sp_old ON sp_old.id = l_old."studentPerformanceId"
    WHERE EXISTS (
        SELECT 1
        FROM "StudentPerformance_Lessons" l_new
        JOIN "StudentPerformance_Students" s_new ON s_new."studentPerformanceId" = l_new."studentPerformanceId"
        WHERE l_new."lessonId" = l_old."lessonId"
          AND s_new."studentId" = s_old."studentId"
          AND l_new."studentPerformanceId" > l_old."studentPerformanceId"
    )
`;

const UNIQUE_INDEXES = [
    ['StudentPerformance_Lessons', 'uq_studentperformance_lessons_perf'],
    ['StudentPerformance_Students', 'uq_studentperformance_students_perf'],
];

// Trả về báo cáo những gì đã làm (để script in ra / dry-run)
const applyUp = async (sequelize, transaction) => {
    const run = (sql, extra = {}) => sequelize.query(sql, { transaction, ...extra });
    const report = { textColumns: [], deletedPerformanceIds: [], uniqueIndexes: [] };

    for (const [table, column] of TEXT_COLUMNS) {
        const [[info]] = await run(`
            SELECT data_type FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = :table AND column_name = :column
        `, { replacements: { table, column } });
        if (!info) {
            report.textColumns.push(`${table}.${column}: không có cột, bỏ qua`);
            continue;
        }
        if (info.data_type === 'text') {
            report.textColumns.push(`${table}.${column}: đã là TEXT`);
            continue;
        }
        await run(`ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE TEXT`);
        report.textColumns.push(`${table}.${column}: ${info.data_type} → TEXT`);
    }

    const [dupRows] = await run(DUPLICATE_IDS_SQL);
    const dupIds = dupRows.map(r => r.id);
    if (dupIds.length > 0) {
        await run(`DELETE FROM "StudentPerformances" WHERE id IN (:ids)`, { replacements: { ids: dupIds } });
    }
    report.deletedPerformanceIds = dupIds;

    for (const [table, indexName] of UNIQUE_INDEXES) {
        await run(`CREATE UNIQUE INDEX IF NOT EXISTS "${indexName}" ON "${table}" ("studentPerformanceId")`);
        report.uniqueIndexes.push(`${table}("studentPerformanceId") → ${indexName}`);
    }
    return report;
};

// Down: chỉ gỡ index và trả cột về VARCHAR(255). Bản ghi trùng đã xoá thì không khôi phục được.
// Sẽ lỗi nếu đã có dữ liệu dài hơn 255 ký tự (cố ý — không cắt mất dữ liệu).
const applyDown = async (sequelize, transaction) => {
    const run = (sql) => sequelize.query(sql, { transaction });
    for (const [, indexName] of UNIQUE_INDEXES) {
        await run(`DROP INDEX IF EXISTS "${indexName}"`);
    }
    for (const [table, column] of TEXT_COLUMNS) {
        await run(`ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE VARCHAR(255)`);
    }
};

module.exports = {
    applyUp,
    applyDown,
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(t => applyUp(queryInterface.sequelize, t));
    },
    async down(queryInterface) {
        await queryInterface.sequelize.transaction(t => applyDown(queryInterface.sequelize, t));
    }
};
