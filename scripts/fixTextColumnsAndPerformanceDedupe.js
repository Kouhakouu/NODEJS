// Chạy migration 20250101000032 trên DB hiện tại (DB không quản lý bằng sequelize-cli db:migrate).
// Toàn bộ nằm trong 1 transaction: lỗi ở bước nào thì không thay đổi gì.
//   node scripts/fixTextColumnsAndPerformanceDedupe.js --dry-run   chạy thử, in kết quả rồi ROLLBACK
//   node scripts/fixTextColumnsAndPerformanceDedupe.js             áp dụng thật (COMMIT)
// Chạy lại nhiều lần vẫn an toàn.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/models');
const { applyUp } = require('../src/migrations/20250101000032-fix-text-columns-and-performance-dedupe');

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
    const t = await db.sequelize.transaction();
    try {
        const report = await applyUp(db.sequelize, t);

        console.log('Cột TEXT:');
        report.textColumns.forEach(line => console.log('  - ' + line));
        console.log(`Kết quả BTVN trùng bị xoá (giữ bản mới nhất): ${report.deletedPerformanceIds.length}` +
            (report.deletedPerformanceIds.length ? ` → id ${report.deletedPerformanceIds.join(', ')}` : ''));
        console.log('Unique index:');
        report.uniqueIndexes.forEach(line => console.log('  - ' + line));

        if (DRY_RUN) {
            await t.rollback();
            console.log('\n[DRY RUN] Đã ROLLBACK — DB không thay đổi.');
        } else {
            await t.commit();
            console.log('\nĐã COMMIT.');
        }
    } catch (err) {
        await t.rollback();
        throw err;
    } finally {
        await db.sequelize.close();
    }
}

main().catch(err => {
    console.error('Lỗi, đã ROLLBACK:', err.message);
    process.exit(1);
});
