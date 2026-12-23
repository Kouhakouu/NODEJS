# Gửi kết quả buổi học cho phụ huynh qua Zalo OA

Trang kết quả buổi học của quản lý có nút **Gửi Zalo** (cạnh **Gửi email**) và cột **Gửi Zalo** để gửi riêng / gửi lại từng học sinh.
Tin được gửi tới **SĐT phụ huynh** đã lưu, phụ huynh không cần quan tâm OA.

Dịch vụ này trước đây tên là ZNS, Zalo nay gọi là **ZBS Template Message**. Trên các trang của Zalo hãy tìm theo tên mới.
Quy định và giá dưới đây đối chiếu với trang của Zalo ngày 23/12/2026, có thể thay đổi.

| Trường hợp | Biến chứa ID mẫu tin | Nội dung |
|---|---|---|
| Đã có kết quả chấm | `ZALO_ZNS_TEMPLATE_GRADED` | Số bài làm được, số bài làm đúng, "Về chi tiết kết quả bài làm, vui lòng truy cập email." |
| Chưa có kết quả (chưa nhập, hoặc 0 bài làm và 0 bài đúng) | `ZALO_ZNS_TEMPLATE_NOT_SUBMITTED` | "Con chưa nộp bài tập về nhà" |
| Học sinh học buổi đầu | _chưa làm_ | Chờ chốt nội dung |

Học sinh vắng không nhận tin. Điều kiện "chưa nộp" trùng với email kết quả.

Code: `src/services/zaloService.js`, `src/services/zaloSendLog.js`, `src/controllers/zaloController.js`, giao diện ở
`REACTJS/src/components/manager/lessonStudentsPerformance.tsx`.

## Chi phí

- **Gói OA**: gửi qua API cần OA doanh nghiệp đã xác thực, dùng gói **Tăng trưởng** (2.500.000đ/năm) hoặc **Toàn diện**
  (6.000.000đ/năm), đã gồm VAT. Gói Tiêu chuẩn không gửi được qua API. <https://zalo.solutions/oa/pricing>
- **Mỗi tin gửi thành công**: 300đ, chưa gồm VAT. Nút "Đến trang thông tin OA" đầu tiên không tính thêm tiền.
  <https://zalo.solutions/business-message/pricing>

## Đăng ký với Zalo (làm 1 lần)

1. **Tạo và xác thực OA doanh nghiệp** tại <https://oa.zalo.me>, rồi mua gói Tăng trưởng trở lên.
2. **Tạo ứng dụng** tại <https://developers.zalo.me>, kích hoạt ứng dụng, ghi lại **App ID** và **Secret key**.
   Người thao tác phải vừa là quản trị viên của OA vừa là quản trị viên của ứng dụng.
3. **Tạo tài khoản ZBS** tại <https://account.zalo.cloud>, liên kết với OA và ứng dụng, nạp tiền.
4. **Tạo 2 mẫu tin** (loại Mẫu tuỳ chỉnh, mục đích Tag 2 – Chăm sóc khách hàng) và gửi duyệt, thường 2–3 ngày làm việc.
   Tên tham số phải **đúng y hệt** bên dưới.

   **Mẫu 1, đã có kết quả**

   > Kết quả bài tập về nhà
   >
   > Trung tâm gửi quý phụ huynh kết quả bài tập về nhà của học sinh `<student_name>`, lớp `<class_name>`, buổi học ngày `<lesson_date>`.
   >
   > Số bài làm được: `<done_task>` ý
   >
   > Số bài làm đúng: `<correct_task>` ý
   >
   > Về chi tiết kết quả bài làm, vui lòng truy cập email.

   **Mẫu 2, chưa nộp**

   > Thông báo bài tập về nhà
   >
   > Trung tâm thông báo tới quý phụ huynh của học sinh `<student_name>`, lớp `<class_name>`, buổi học ngày `<lesson_date>`: Con chưa nộp bài tập về nhà.

   | Tham số | Cài đặt kỹ thuật cần chọn | Ví dụ |
   |---|---|---|
   | `student_name` | Tên khách hàng (30) | Nguyễn Văn An |
   | `class_name` | Nhãn tuỳ chỉnh (30) | TX_9S3 |
   | `lesson_date` | Thời gian (20) | 15/12/2026 |
   | `done_task` | Nhãn tuỳ chỉnh (30) | 8/10 |
   | `correct_task` | Nhãn tuỳ chỉnh (30) | 7.25/8 |

   Lưu ý khi duyệt: không viết tắt (không ghi "BTVN"), không chèn link / số điện thoại / biểu tượng trong nội dung.
   Thêm 1 nút **Đến trang thông tin OA**: Zalo có thể yêu cầu mẫu có ít nhất 1 nút, và nút này miễn phí.
   Ở ghi chú kiểm duyệt nên ghi rõ người nhận là phụ huynh có con đang học tại trung tâm.
5. **Lấy refresh token** tại <https://developers.zalo.me/tools/explorer>: chọn ứng dụng → **OA Access Token** →
   **Lấy Access Token** → chọn OA → đồng ý cấp quyền (có quyền gửi tin qua số điện thoại) → copy **refresh token**.

## Cấu hình backend

1. Tạo 2 bảng `ZaloOaTokens` (token) và `ZaloSendLogs` (lịch sử gửi) (chạy 1 lần, chạy lại vẫn an toàn). Phải chạy với `DATABASE_URL` của DB đang dùng thật:

   ```
   node scripts/addZaloOaTokens.js
   ```

2. Điền các biến vào `.env` ở máy, và vào Vercel (Project → Settings → Environment Variables) cho bản chạy thật.
   Sửa biến trên Vercel xong phải **Redeploy** mới có hiệu lực.

   ```
   ZALO_ZNS_MODE=development
   ZALO_ZNS_TEST_PHONE=...            # SĐT quản trị viên của ứng dụng hoặc OA
   ZALO_APP_ID=...
   ZALO_APP_SECRET=...
   ZALO_OA_REFRESH_TOKEN=...
   ZALO_ZNS_TEMPLATE_GRADED=...
   ZALO_ZNS_TEMPLATE_NOT_SUBMITTED=...
   ```

3. Thử ở `development`: bấm **Gửi riêng** cho 1 học sinh có điểm và 1 học sinh chưa nộp. Tin tới `ZALO_ZNS_TEST_PHONE`,
   không tới phụ huynh.
4. Đúng rồi thì đổi `ZALO_ZNS_MODE=production`. Từ lúc này bấm gửi là gửi thật và mất tiền.

| `ZALO_ZNS_MODE` | Ý nghĩa |
|---|---|
| `dry-run` (mặc định) | Không gọi Zalo, chỉ dựng nội dung tin để xem trước |
| `development` | Gọi Zalo thật, mọi tin tới `ZALO_ZNS_TEST_PHONE` |
| `production` | Gửi thật tới phụ huynh, có tính phí |

## Khi vận hành

- **Giờ gửi**: Zalo chặn gửi từ 22 giờ đến 7 giờ sáng (lỗi -133).
- **Gửi trùng**: tin gửi thật được ghi vào bảng `ZaloSendLogs`. Bấm **Gửi Zalo** lần nữa chỉ gửi cho em chưa nhận.
  Muốn gửi lại cho em đã nhận (vd vừa sửa điểm) thì bấm **Gửi lại** ở dòng của em đó và xác nhận; tin này vẫn tính phí.
  Nhãn **Không rõ** nghĩa là mất kết nối giữa chừng: hỏi phụ huynh trước khi gửi lại.
- **Hạn mức**: OA có hạn mức số tin mỗi ngày, Zalo tự điều chỉnh theo chất lượng gửi (lỗi -144).
- **Token**: access token sống 25 giờ, refresh token 3 tháng và chỉ dùng 1 lần. Backend tự làm mới và lưu vào bảng
  `ZaloOaTokens`; `ZALO_OA_REFRESH_TOKEN` chỉ dùng khi bảng còn trống. Đừng lấy token mới ở API Explorer khi không cần,
  vì có thể làm hỏng cặp token đang dùng. Nếu báo lỗi token (vd hơn 3 tháng không gửi), lấy refresh token mới rồi chạy:

  ```
  node scripts/addZaloOaTokens.js --refresh-token=<refresh_token_moi>
  ```

- **SĐT**: backend tự đổi sang dạng `84xxxxxxxxx`; ô ghi nhiều số thì lấy số hợp lệ đầu tiên.
- Bảng mã lỗi: <https://developers.zalo.me/docs/zbs-template-message/bang-ma-loi/>
