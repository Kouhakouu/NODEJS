'use strict';
// Lịch sử lớp của học sinh: mỗi dòng = 1 khoảng thời gian học sinh thuộc 1 lớp.
//   - startDate: ngày bắt đầu thuộc lớp; endDate: ngày bắt đầu KHÔNG còn thuộc lớp (NULL = đang học)
//   - startEstimated / endEstimated: ngày suy ra từ dữ liệu cũ, không phải do người dùng nhập
//   - className: chép lại tên lớp để lịch sử còn đọc được khi lớp bị xoá (classId thành NULL)
// Student_Classes vẫn là danh sách lớp HIỆN TẠI; bảng này chỉ ghi lại diễn biến.
//
// applyUp vừa tạo bảng vừa đối chiếu với Student_Classes, chạy lại bao nhiêu lần cũng an toàn.
// Nên chạy lại sau khi deploy, hoặc sau khi sửa Student_Classes trực tiếp bằng SQL.
// DB KHÔNG quản lý bằng sequelize-cli db:migrate → chạy bằng:
//   node scripts/syncStudentClassHistory.js --dry-run   (chạy thử rồi ROLLBACK)
//   node scripts/syncStudentClassHistory.js             (áp dụng thật)

const VN_TODAY = `(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
const vnDate = (column) => `(${column} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;

const CREATE_SQL = [
    `CREATE TABLE IF NOT EXISTS "Student_Class_History" (
        "id" SERIAL PRIMARY KEY,
        "studentId" INTEGER NOT NULL REFERENCES "Students"("id") ON UPDATE CASCADE ON DELETE CASCADE,
        "classId" INTEGER REFERENCES "Classes"("id") ON UPDATE CASCADE ON DELETE SET NULL,
        "className" VARCHAR(255) NOT NULL,
        "startDate" DATE NOT NULL,
        "endDate" DATE,
        "startEstimated" BOOLEAN NOT NULL DEFAULT FALSE,
        "endEstimated" BOOLEAN NOT NULL DEFAULT FALSE,
        "startedBy" INTEGER REFERENCES "Users"("userId") ON UPDATE CASCADE ON DELETE SET NULL,
        "endedBy" INTEGER REFERENCES "Users"("userId") ON UPDATE CASCADE ON DELETE SET NULL,
        "endReason" TEXT,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK ("endDate" IS NULL OR "endDate" >= "startDate")
    )`,
    // Mỗi học sinh chỉ có tối đa 1 khoảng đang mở trong 1 lớp
    `CREATE UNIQUE INDEX IF NOT EXISTS "uq_student_class_history_open"
        ON "Student_Class_History" ("studentId", "classId") WHERE "endDate" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "idx_student_class_history_student" ON "Student_Class_History" ("studentId", "startDate")`,
    `CREATE INDEX IF NOT EXISTS "idx_student_class_history_class" ON "Student_Class_History" ("classId", "startDate")`,
];

// Các buổi mỗi học sinh từng có tên, theo lớp. hasWork = có bài đã chấm trong buổi đó.
// Chỉ có tên trong buổi thì CHƯA chắc đã học: trước đây thêm học sinh vào lớp là em được
// ghi "có mặt" ở mọi buổi chưa chốt, kể cả buổi trước khi vào lớp.
const SEEN_CTE = `
    seen AS (
        SELECT x."studentId", lc."classId", ${vnDate('l."lessonDate"')} AS day, BOOL_OR(x."hasWork") AS "hasWork"
        FROM (
            SELECT "studentId", "lessonId", ("gradedFileUrl" IS NOT NULL) AS "hasWork" FROM "Lesson_Students"
            UNION ALL
            SELECT sps."studentId", spl."lessonId", (sp."doneTask" > 0 OR sp."totalScore" > 0)
            FROM "StudentPerformances" sp
            JOIN "StudentPerformance_Students" sps ON sps."studentPerformanceId" = sp.id
            JOIN "StudentPerformance_Lessons" spl ON spl."studentPerformanceId" = sp.id
        ) x
        JOIN "Lesson_Classes" lc ON lc."lessonId" = x."lessonId"
        JOIN "Lessons" l ON l.id = x."lessonId"
        GROUP BY x."studentId", lc."classId", ${vnDate('l."lessonDate"')}
    )`;

// Trả về số dòng đã xử lý ở mỗi bước (để script in ra / dry-run)
const applyUp = async (sequelize, transaction) => {
    const run = (sql) => sequelize.query(sql, { transaction });
    for (const sql of CREATE_SQL) await run(sql);

    // 1) Đang mở trong lịch sử nhưng không còn trong lớp (bị xoá ngoài luồng ghi lịch sử)
    const [closed] = await run(`
        UPDATE "Student_Class_History" h
        SET "endDate" = GREATEST(h."startDate", ${VN_TODAY}), "endEstimated" = TRUE, "updatedAt" = NOW()
        WHERE h."endDate" IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM "Student_Classes" sc
              WHERE sc."studentId" = h."studentId" AND sc."classId" = h."classId"
          )
        RETURNING h.id
    `);

    // 2) Từng học ở lớp nhưng nay không còn: từ buổi đầu tới hết buổi cuối thấy được.
    //    Có buổi nộp bài thì chỉ tính theo các buổi đó (xem ghi chú ở SEEN_CTE).
    //    Chạy TRƯỚC bước 3 và chỉ cho cặp chưa có lịch sử nào.
    const [former] = await run(`
        WITH ${SEEN_CTE}
        INSERT INTO "Student_Class_History"
            ("studentId", "classId", "className", "startDate", "endDate", "startEstimated", "endEstimated")
        SELECT s."studentId", s."classId", c."className",
               COALESCE(MIN(s.day) FILTER (WHERE s."hasWork"), MIN(s.day)),
               COALESCE(MAX(s.day) FILTER (WHERE s."hasWork"), MAX(s.day)) + 1,
               TRUE, TRUE
        FROM seen s
        JOIN "Classes" c ON c.id = s."classId"
        JOIN "Students" st ON st.id = s."studentId"
        WHERE NOT EXISTS (
                  SELECT 1 FROM "Student_Classes" sc
                  WHERE sc."studentId" = s."studentId" AND sc."classId" = s."classId")
          AND NOT EXISTS (
                  SELECT 1 FROM "Student_Class_History" h
                  WHERE h."studentId" = s."studentId" AND h."classId" = s."classId")
        GROUP BY s."studentId", s."classId", c."className"
        RETURNING id
    `);

    // 3) Đang trong lớp nhưng chưa có khoảng đang mở. Cặp chưa có lịch sử: lấy ngày sớm hơn giữa
    //    ngày tạo liên kết và buổi nộp bài đầu tiên (ngày tạo liên kết từng bị đặt lại mỗi khi
    //    admin sửa hồ sơ). Cặp đã có lịch sử: học sinh quay lại lớp, lấy ngày tạo liên kết.
    const [opened] = await run(`
        WITH ${SEEN_CTE},
        work AS (
            SELECT "studentId", "classId", MIN(day) AS day FROM seen WHERE "hasWork" GROUP BY 1, 2
        ),
        links AS (
            SELECT "studentId", "classId", ${vnDate('MIN("createdAt")')} AS day
            FROM "Student_Classes" GROUP BY 1, 2
        ),
        past AS (
            SELECT "studentId", "classId", MAX("endDate") AS day FROM "Student_Class_History" GROUP BY 1, 2
        )
        INSERT INTO "Student_Class_History"
            ("studentId", "classId", "className", "startDate", "startEstimated")
        SELECT k."studentId", k."classId", c."className",
               CASE WHEN p."studentId" IS NULL THEN LEAST(k.day, w.day) ELSE GREATEST(k.day, p.day) END,
               TRUE
        FROM links k
        JOIN "Classes" c ON c.id = k."classId"
        LEFT JOIN work w ON w."studentId" = k."studentId" AND w."classId" = k."classId"
        LEFT JOIN past p ON p."studentId" = k."studentId" AND p."classId" = k."classId"
        WHERE NOT EXISTS (
            SELECT 1 FROM "Student_Class_History" h
            WHERE h."studentId" = k."studentId" AND h."classId" = k."classId" AND h."endDate" IS NULL)
        RETURNING id
    `);

    return { closed: closed.length, former: former.length, opened: opened.length };
};

module.exports = {
    applyUp,
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(t => applyUp(queryInterface.sequelize, t));
    },
    async down(queryInterface) {
        await queryInterface.dropTable('Student_Class_History');
    }
};
