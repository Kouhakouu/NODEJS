# Gửi kết quả buổi học cho phụ huynh qua Zalo OA (ZNS)

Trang kết quả buổi học của quản lý có nút **Gửi Zalo** (cạnh **Gửi email**) và cột **Gửi Zalo** để gửi riêng / gửi lại từng học sinh.
Tin được gửi bằng **ZNS** (Zalo Notification Service) tới **SĐT phụ huynh** đã lưu, phụ huynh không cần quan tâm OA.

Nội dung tin (học sinh vắng không nhận tin, giống email):

| Trường hợp | Mẫu tin | Nội dung |
|---|---|---|
| Đã có kết quả chấm | `ZALO_ZNS_TEMPLATE_GRADED` | Số bài làm được, số bài làm đúng, cuối tin: "Về chi tiết kết quả bài làm, vui lòng truy cập email." |
| Chưa có kết quả (chưa nhập, hoặc 0 bài làm và 0 bài đúng) | `ZALO_ZNS_TEMPLATE_NOT_SUBMITTED` | "Con chưa nộp BTVN" |
| Học sinh học buổi đầu | _chưa làm_ | Chờ chốt nội dung |

Điều kiện "chưa nộp" trùng với email kết quả, để tin Zalo và email luôn nói cùng một điều.

Code: `src/services/zaloService.js` (gọi Zalo, token, nội dung tin), `src/controllers/zaloController.js` (API
`POST /manager/classes/:classId/lessons/:lessonId/send-results-zalo`), giao diện ở
`REACTJS/src/components/manager/lessonStudentsPerformance.tsx`.

## Chế độ chạy (`ZALO_ZNS_MODE`)

| Giá trị | Ý nghĩa |
|---|---|
| `dry-run` (mặc định) | Không gọi Zalo. Bấm Gửi Zalo chỉ dựng nội dung tin; di chuột vào ô "Thử (chưa gửi)" để xem. Dùng khi chưa có tài khoản. |
| `development` | Gọi Zalo thật ở chế độ phát triển: chỉ gửi được tới SĐT của quản trị viên / người thử của ứng dụng trên Zalo for Developers, không tính phí. Dùng để thử mẫu tin. |
| `production` | Gửi thật tới phụ huynh, mỗi tin thành công bị trừ phí trong tài khoản ZNS. |

## Các bước đăng ký (làm 1 lần)

Giá cước, thời gian duyệt và giao diện trang có thể thay đổi; luôn đối chiếu với tài liệu chính thức:
<https://developers.zalo.me/docs/zalo-notification-service>.

1. **Tạo Zalo Official Account** tại <https://oa.zalo.me> và **xác thực OA** (xác thực tổ chức/doanh nghiệp bằng giấy tờ
   của trung tâm). ZNS chỉ dùng được với OA đã xác thực.
2. **Tạo ứng dụng** tại <https://developers.zalo.me> → lấy **App ID** và **Secret key** (trang cài đặt ứng dụng).
   Liên kết OA với ứng dụng (mục Official Account của ứng dụng).
3. **Đăng ký ZNS và nạp tiền**: tài khoản Zalo Cloud Account (ZCA) tại <https://account.zalo.cloud>, liên kết với OA,
   nạp số dư để trả phí tin.
4. **Tạo 2 mẫu tin ZNS** trong trang quản lý ZNS và chờ Zalo duyệt. Tên tham số phải **đúng y hệt** như dưới đây
   (backend gửi đúng các tên này). Đề xuất nội dung:

   **Mẫu 1 — đã có kết quả** → ID mẫu đặt vào `ZALO_ZNS_TEMPLATE_GRADED`

   > Kết quả bài tập về nhà
   >
   > Trung tâm xin gửi kết quả bài tập về nhà của học sinh `<student_name>`, lớp `<class_name>`, buổi học ngày `<lesson_date>`:
   > - Số bài làm được: `<done_task>` ý
   > - Số bài làm đúng: `<correct_task>` ý
   >
   > Về chi tiết kết quả bài làm, vui lòng truy cập email.

   **Mẫu 2 — chưa nộp** → ID mẫu đặt vào `ZALO_ZNS_TEMPLATE_NOT_SUBMITTED`

   > Kết quả bài tập về nhà
   >
   > Trung tâm xin thông báo: học sinh `<student_name>`, lớp `<class_name>`, buổi học ngày `<lesson_date>`: Con chưa nộp BTVN.

   | Tham số | Giá trị backend gửi | Ví dụ |
   |---|---|---|
   | `student_name` | Họ tên học sinh, cắt còn tối đa 30 ký tự | Nguyễn Văn An |
   | `class_name` | Tên lớp, tối đa 30 ký tự | 7S1 |
   | `lesson_date` | Ngày buổi học, dạng dd/mm/yyyy | 15/12/2026 |
   | `done_task` | Số ý làm được / tổng số ý BTVN | 8/10 |
   | `correct_task` | Số ý làm đúng / số ý làm được | 7/8 |

   Khi đăng ký, chọn kiểu tham số phù hợp cho từng tham số. Nếu Zalo đặt giới hạn độ dài khác 30 ký tự cho tên
   học sinh / tên lớp thì sửa `PARAM_MAX` trong `src/services/zaloService.js`. Muốn đổi câu chữ trong tin thì
   sửa trên mẫu ZNS (và cập nhật `previewText` trong `buildLessonResultZns` cho khớp phần xem trước).
5. **Lấy refresh token của OA**: vào API Explorer <https://developers.zalo.me/tools/explorer>, chọn loại
   **OA Access Token**, chọn ứng dụng và OA, bấm lấy token → copy **refresh token**.

## Cấu hình backend

1. Tạo bảng lưu token (chạy 1 lần, an toàn nếu chạy lại):

   ```
   node scripts/addZaloOaTokens.js
   ```

2. Điền `.env` (xem `.env.example`):

   ```
   ZALO_ZNS_MODE=development
   ZALO_APP_ID=...
   ZALO_APP_SECRET=...
   ZALO_OA_REFRESH_TOKEN=...
   ZALO_ZNS_TEMPLATE_GRADED=...
   ZALO_ZNS_TEMPLATE_NOT_SUBMITTED=...
   ```

   Trên Vercel thì đặt các biến này trong Project Settings → Environment Variables.
3. Thử ở `development` với SĐT quản trị viên ứng dụng, thấy tin đến đúng thì đổi sang `production`.

## Về token

- Access token của OA sống khoảng 25 giờ, refresh token khoảng 3 tháng và **chỉ dùng được 1 lần**: mỗi lần làm mới,
  Zalo trả cặp token mới. Backend tự làm mới và lưu cặp mới vào bảng `ZaloOaTokens`; `ZALO_OA_REFRESH_TOKEN` trong
  `.env` chỉ được dùng lần đầu khi bảng còn trống.
- Nếu không gửi tin nào quá 3 tháng, refresh token hết hạn và màn hình sẽ báo lỗi token. Khi đó lấy refresh token mới
  ở API Explorer (bước 5) rồi chạy:

  ```
  node scripts/addZaloOaTokens.js --refresh-token=<refresh_token_moi>
  ```

## Số điện thoại phụ huynh

Backend tự đổi sang dạng `84xxxxxxxxx`. Ô SĐT ghi nhiều số (vd `0912 345 678 / 0987 654 321`) thì lấy số hợp lệ đầu
tiên. Học sinh thiếu hoặc sai SĐT được liệt kê riêng sau khi gửi để bổ sung.
