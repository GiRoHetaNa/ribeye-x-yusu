# 肋眼X魚酥 App 骨架（Capacitor）

這是 Android App 的外殼骨架：把現有 fucktaxi 頁面包進原生殼，之後才能用背景 GPS、
原生導航跳轉與推播。後台一樣是 NAS 上的 line-bridge，手機只是殼＋顯示。

## 注意

- `appId` 目前是暫定值 `tw.giro.ribeyeyusu`，**上架前必須定案**（發布後不能改）。
  要改就改 `capacitor.config.json` 的 appId，再重新 `npx cap add android`。
- App 顯示名稱暫定 `RibeyeXYusu`，正式中文名待定。

## 在開發機上跑起來（Pixel 10）

```sh
cd app
npm install
npx cap add android      # 第一次才需要，產生 android/ 專案
npx cap sync
npx cap open android     # 用 Android Studio 開啟，連 Pixel 10 執行
```

## 兩種模式

1. **本機頁面模式（預設）**：殼載入 `www/index.html`（fucktaxi 計時頁），離線可用；
   `www/nas-check.html` 是 NAS 連線檢查頁，會去問 NAS 的 `/api/state`。
2. **NAS 頁面模式（整合版）**：在 `capacitor.config.json` 的 `server` 加上
   `"url": "http://100.89.88.57:8788/fucktaxi"`，App 一開就是 NAS 送出的整合頁
   （含指定人物擷取面板）。手機需開 Tailscale。之後要走這條或原生化的路線，
   等階段一驗收後再定。

## 骨架範圍

這版只有：殼、計時頁、NAS 連線檢查、定位套件（@capacitor/geolocation）已掛上。
未做：背景定位、推播、自動跳導航的原生 intent、正式圖示與啟動畫面。
