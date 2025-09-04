{
  "name": "taiwan-foreclosure-scraper",
  "version": "1.0.0",
  "description": "A web scraper for Taiwan court auction data.",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "start-job": "node scraper-job.js",
    "start-job-movable": "node scraper-job-movable.js"
  },
  "dependencies": {
    "@google-cloud/storage": "^7.11.0",
    "express": "^4.19.2",
    "google-auth-library": "^9.11.0",
    "puppeteer": "21.11.0",
    "puppeteer-extra": "^3.3.6",
    "puppeteer-extra-plugin-stealth": "^2.11.2",
    "xlsx": "^0.18.5"
  }
}
```

---

#### 後續步驟

1.  **更新 `package.json`**：請您直接使用 Canvas 中更新後的內容。
2.  **安裝套件**：請在您的 Cloud Shell 中，再次執行以下指令，來安裝我們剛剛加入的 `express` 套件：
    ```bash
    npm install
    

