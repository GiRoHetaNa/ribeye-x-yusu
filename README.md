# 肋眼X魚酥 Ribeye X Yusu

計程車派單自動化：NAS 後台以備用 LINE 帳號（iPad 副裝置身分）登入收派單群訊息全文，拆單、算路程、排序後推到手機前端；司機確認後由 NAS 直接送出喊單，送出成功自動開啟 Google Maps 導航到上車點。

舊版計時工具 fucktaxi（穩定版）保存在 GiRoHetaNa/fucktaxi，本專案是它的後繼整合版，兩者分開維護。

## 架構

```
派單群（LINE）
   ↓ 訊息全文
NAS（Docker, server.mjs）
   linejs 以 iPad 身分登入備用帳號 → 收訊 → 規則拆單 → 算路程排序
   ↕ Tailscale
手機前端（fucktaxi.html）
   大卡片顯示、確認喊單、送出成功自動跳 Google 導航
```

## 目前狀態（2026-12-28，階段一）

- server.mjs 已部署於 NAS（Docker 容器 line-bridge，埠 8788），QR 登入頁可自動重生 QR（約 30 秒過期一張）。
- 階段一功能：擷取「指定人物」的訊息至專屬清單（target-messages），fucktaxi 頁面同源掛載擷取面板（/fucktaxi）。
- 待完成：QR 登入實測、指定人物擷取驗收、NAS 連續運轉 72 小時驗收。

## 設計原則（已定案）

- 路程只在需要時算：客人下車、結算畫面結束（空車時刻）才觸發計算；喊單前對選中單做最後一次含路況計算。
- 解析不完全或無法解析的單不硬給答案：只呈現原文並標註缺漏，不猜、不補。
- 喊單送出須在使用者掌控下；送出成功才跳導航。
- 確認接單後，喊單訊息送出不超過 3 秒。

## 執行

```
npm install
node server.mjs   # 網頁 UI 預設埠 8787（NAS 部署使用 8788 對外）
```

## 安全

登入憑證與訊息紀錄（storage.json、token.txt、config.json、*.jsonl、qr.png）只存於 NAS 本機，已列入 .gitignore，永不進版控。
