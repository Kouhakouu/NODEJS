// Tạo bảng Student_Class_History (lịch sử lớp) và đối chiếu với danh sách lớp hiện tại.
// Xem migration 20250101000034. Toàn bộ nằm trong 1 transaction, chạy lại nhiều lần vẫn an toàn.
//   node scripts/syncStudentClassHistory.js --dry-run   chạy thử, in kết quả rồi ROLLBACK
//   node scripts/syncStudentClassHistory.js             áp dụng thật (COMMIT)
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/models');
const { applyUp } = require('../src/migrations/20250101000034-create-student-class-history');

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
    const t = await db.sequelize.transaction();
    try {
        const report = await applyUp(db.sequelize, t);
        console.log(`Đang học, mở lịch sử mới:            ${report.opened}`);
        console.log(`Đã rời lớp, khôi phục ước tính:      ${report.former}`);
        console.log(`Không còn trong lớp, đóng lịch sử:   ${report.closed}`);
        if (DRY_RUN) {
            await t.rollback();
            console.log('\n[DRY RUN] Đã ROLLBACK — DB không thay đổi.');
        } else {
            await t.commit();
            console.log('\nĐã COMMIT.');
        }
    } catch (err) {
        if (!t.finished) await t.rollback();
        throw err;
    } finally {
        await db.sequelize.close();
    }
}

main().catch(err => {
    console.error('Lỗi, đã ROLLBACK:', err.message);
    process.exit(1);
});
