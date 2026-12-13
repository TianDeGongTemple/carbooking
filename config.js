/**
 * config.js — 前端設定（本檔會公開在網路上，只能放公開資訊，不可放任何 secret／token）
 *
 * API_URL：Apps Script「部署 → 網頁應用程式」後取得的網址（結尾為 /exec）
 *   例：https://script.google.com/macros/s/AKfycb..../exec
 * LIFF_ID：LINE Developers → LINE Login channel →「LIFF」分頁的 LIFF ID（第二階段 2-1）
 *   留空＝不啟用 LINE 自動登入，只用志工代碼＋電話末四碼登入
 */
window.APP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbz3Q_ILYIYoU_VoDmse6q54NGNGDgk2_wV2G6i0keLLYnJbEZkminNGCTiT8Kc-KbKy/exec',
  APP_NAME: '公務車預約平台',
  LIFF_ID: '2012934977-YKU4aAaw'   // 12/13 改接正式（退版／測試環境：'2013045382-XqYn8sG4'）
};
