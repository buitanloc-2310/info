# Cổng Hồ Sơ Đối Tác & Quản Trị CMS — Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First

Gói triển khai Cloudflare Pages + Functions hoàn chỉnh (gồm trang công khai riêng tư `noindex` và trang quản trị `/admin` với trình soạn thảo Word A4 + CMS toàn văn 12 trang).

## 1. Cấu hình Biến Môi Trường (Bắt buộc — Không cần khởi tạo tài khoản)
Vào **Cloudflare Dashboard → Workers & Pages → Dự án của bạn → Settings → Environment Variables** và thêm 2 biến sau (khuyến nghị chọn **Encrypt / Secret**):

- `ADMIN_EMAIL` — Email đăng nhập quản trị `/admin` (ví dụ: `lienhe@skyfirst.io.vn`)
- `ADMIN_PASSWORD` — Mật khẩu đăng nhập quản trị `/admin`
- `RESEND_API_KEY` — API Key của Resend để tự động gửi thư xác nhận cho đối tác & thông báo nội bộ về phòng ban phụ trách
- *(Tùy chọn)* `RESEND_FROM` — Địa chỉ gửi đi đã xác thực trên Resend (mặc định: `Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First <noreply@skyfirst.io.vn>`)
- *(Tùy chọn)* `SESSION_SECRET` — Chuỗi ký phiên đăng nhập ngẫu nhiên (nếu bỏ trống hệ thống tự dẫn xuất an toàn từ `ADMIN_PASSWORD`)

## 2. Kết nối Cơ sở dữ liệu & Kho lưu trữ (Bindings)
Trong **Settings → Functions → Bindings** (hoặc dùng sẵn `wrangler.toml`):
- **D1 Database Binding:** Tên biến `DB` → chọn database `wed` (`942c7ed9-fd5e-458c-a71f-977269a4ec34`)
- **R2 Bucket Binding:** Tên biến `BUCKET` → chọn bucket `sfec-app-files`

*(Bảng dữ liệu sẽ tự động khởi tạo ở lần gọi API đầu tiên, hoặc bạn có thể chạy trước `wrangler d1 execute wed --remote --file=schema.sql`.)*

## 3. Triển khai
- Kéo thả/đẩy toàn bộ thư mục này lên GitHub kết nối Cloudflare Pages (Build command: **để trống**, Build output directory: **`public`**), hoặc chạy:
  ```bash
  npx wrangler deploy
  ```
- Truy cập trang công khai tại `/` và trang quản trị nội bộ tại `/admin`.
- Website mặc định chặn tìm kiếm công khai qua `robots.txt`, `_headers` (`X-Robots-Tag: noindex, nofollow`) và thẻ `<meta name="robots">`.
