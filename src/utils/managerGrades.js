// Tiện ích dùng chung cho việc "1 quản lý phụ trách nhiều khối".
//
// Nguồn dữ liệu chuẩn là bảng Manager_Grades (mỗi khối 1 dòng).
// Cột cũ Managers.gradeLevel vẫn được ghi kèm dạng "6,7,8,9" để:
//   - dữ liệu cũ (1 khối) chạy được ngay cả khi chưa backfill,
//   - rollback về bản build cũ vẫn đọc được khối của quản lý.
// Mọi chỗ ĐỌC khối phải dùng getManagerGradeLevels(), không đọc thẳng cột cũ.
const db = require('../models');

// "6,7,8,9" hoặc ["6"," 7"] -> ["6","7","8","9"] (bỏ rỗng, bỏ trùng, giữ thứ tự nhập)
function parseGradeLevels(input) {
    const raw = Array.isArray(input) ? input : String(input ?? '').split(/[,;|\n]/);
    const seen = new Set();
    const result = [];
    for (const item of raw) {
        const value = String(item ?? '').trim();
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(value);
    }
    return result;
}

// Mảng khối -> chuỗi hiển thị / lưu cột cũ
function formatGradeLevels(input) {
    return parseGradeLevels(input).join(',');
}

// Điều kiện lọc Classes.gradeLevel theo các khối của quản lý.
// Danh sách rỗng => Op.in [] => không khớp lớp nào (an toàn, không lộ dữ liệu khối khác).
function gradeLevelWhere(levels) {
    return { [db.Sequelize.Op.in]: parseGradeLevels(levels) };
}

// Danh sách khối của 1 quản lý. Ném lỗi 404 nếu không có manager.
async function getManagerGradeLevels(managerId, options = {}) {
    const manager = await db.Manager.findByPk(managerId, {
        attributes: ['userId', 'gradeLevel'],
        include: [{ model: db.Manager_Grade, as: 'grades', attributes: ['gradeLevel'] }],
        transaction: options.transaction
    });
    if (!manager) {
        const error = new Error('Manager not found');
        error.statusCode = 404;
        throw error;
    }
    const fromTable = parseGradeLevels((manager.grades || []).map(g => g.gradeLevel));
    // Quản lý cũ chưa backfill sang Manager_Grades thì đọc tạm cột cũ
    return fromTable.length ? fromTable : parseGradeLevels(manager.gradeLevel);
}

// Ghi đè toàn bộ danh sách khối của 1 quản lý (xoá hết rồi thêm lại),
// đồng thời đồng bộ cột cũ Managers.gradeLevel. Trả về mảng khối đã lưu.
async function setManagerGradeLevels(managerId, input, options = {}) {
    const transaction = options.transaction;
    const levels = parseGradeLevels(input);

    await db.Manager_Grade.destroy({ where: { managerId }, transaction });
    if (levels.length) {
        await db.Manager_Grade.bulkCreate(
            levels.map(gradeLevel => ({ managerId, gradeLevel })),
            { transaction, ignoreDuplicates: true }
        );
    }
    await db.Manager.update(
        { gradeLevel: levels.join(',') },
        { where: { userId: managerId }, transaction }
    );
    return levels;
}

module.exports = {
    parseGradeLevels,
    formatGradeLevels,
    gradeLevelWhere,
    getManagerGradeLevels,
    setManagerGradeLevels
};
