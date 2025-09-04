// 引入所需套件
const { addExtra } = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const puppeteer = addExtra(require('puppeteer'));
const xlsx = require('xlsx');
const path = require('path');
const fs = require('fs');
const { Storage } = require('@google-cloud/storage');

// --- 儲存桶與專案設定 ---
const BUCKET_NAME = 'foreclosure-data-bucket-lin-2025';
const PROJECT_ID = 'daring-tracer-470401-u1';
const JSON_OUTPUT_FILENAME = 'movableAuctionData.json';
// ---------------------------------------------------------

puppeteer.use(StealthPlugin());

const storage = new Storage({
    projectId: PROJECT_ID,
    keyFilename: './key.json'
});
const bucket = storage.bucket(BUCKET_NAME);
const downloadPath = path.resolve('/tmp');
const jsonOutputPath = path.resolve('/tmp', JSON_OUTPUT_FILENAME);

/**
 * 這是動產爬蟲的主要函式
 */
async function scrapeMovableData() {
    let browser;
    try {
        // --- 步驟 1: 讀取 GCS 上的舊資料 ---
        console.log(`正在從 GCS 下載現有的 ${JSON_OUTPUT_FILENAME}...`);
        let existingDataMap = new Map();
        try {
            const data = await bucket.file(JSON_OUTPUT_FILENAME).download();
            const parsedData = JSON.parse(data.toString());
            if (Array.isArray(parsedData.data)) {
                parsedData.data.forEach(item => {
                    if (item.caseNumber && item.caseNumber !== 'N/A') {
                        existingDataMap.set(item.caseNumber, item);
                    }
                });
            }
            console.log(`成功讀取 ${existingDataMap.size} 筆現有案件。`);
        } catch (error) {
            if (error.code === 404) {
                console.log('找不到現有的資料檔案，將建立新的檔案。');
            } else {
                throw error;
            }
        }

        // --- 步驟 2: 抓取新資料 ---
        console.log('啟動瀏覽器...');
        const launchOptions = {
            headless: "new",
            timeout: 120000,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        };
        if (process.env.CLOUD_RUN_JOB) {
            console.log('偵測到 Cloud Run Job 環境，設定 Chrome 路徑...');
            launchOptions.executablePath = '/usr/bin/google-chrome';
        }
        browser = await puppeteer.launch(launchOptions);
        const page = await browser.newPage();
        const targetUrl = 'https://aomp109.judicial.gov.tw/judbp/wkw/WHD1A02.htm';
        console.log(`[Puppeteer] 正在前往目標網頁: ${targetUrl}`);
        await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 180000 });
        console.log('網頁已成功載入。');
        const formFrame = await page.waitForFrame(frame => frame.name() === 'bottom');
        if (!formFrame) throw new Error('無法找到名為 "bottom" 的主表單 iframe。');
        console.log('成功找到主表單 iframe。');
        const movableRadioButtonSelector = 'input[name="proptype"][value="C54"]';
        console.log('正在 iframe 中點擊 "動產" 選項...');
        await formFrame.waitForSelector(movableRadioButtonSelector, { timeout: 30000 });
        await formFrame.click(movableRadioButtonSelector);
        console.log('已選擇 "動產" 標的。');
        const queryButtonSelector = '#btn_ok';
        console.log('正在點擊 "查詢" 按鈕...');
        await formFrame.waitForSelector(queryButtonSelector);
        await formFrame.click(queryButtonSelector);
        console.log('已點擊查詢。');
        const resultsFrame = await page.waitForFrame(
            frame => frame.name() === 'frame-main' && frame.url().includes('WHD1A03'),
            { timeout: 60000 }
        );
        console.log('成功找到查詢結果的 iframe。');
        const downloadLinkSelector = 'a[href*="exportExcel"]';
        console.log('正在 iframe 中點擊 "查詢結果另存Excel"...');
        await resultsFrame.waitForSelector(downloadLinkSelector, { timeout: 30000 });
        
        const client = await page.target().createCDPSession();
        await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadPath });
        console.log(`已設定下載路徑至: ${downloadPath}`);

        await resultsFrame.click(downloadLinkSelector);
        
        const expectedFilePath = path.join(downloadPath, 'WHD1A03.xls');
        console.log(`正在等待檔案下載: ${expectedFilePath}`);
        let downloaded = false;
        for (let i = 0; i < 60; i++) {
            if (fs.existsSync(expectedFilePath)) {
                downloaded = true;
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!downloaded) throw new Error('等待檔案下載超時。');
        console.log(`檔案已成功下載至: ${expectedFilePath}`);
        const rawJsonData = convertExcelToJson(expectedFilePath);
        
        // --- 步驟 3: 合併與更新 ---
        const newFormattedData = formatMovableData(rawJsonData).data;
        console.log(`從網站上抓取到 ${newFormattedData.length} 筆新的公告案件。`);
        
        let updateCount = 0;
        let newCount = 0;
        newFormattedData.forEach(newItem => {
            if (newItem.caseNumber && existingDataMap.has(newItem.caseNumber)) {
                const oldItem = existingDataMap.get(newItem.caseNumber);
                existingDataMap.set(newItem.caseNumber, {
                    ...oldItem,
                    ...newItem,
                    status: '待拍', // 【修正】更新狀態文字
                    finalPrice: null
                });
                updateCount++;
            } else if (newItem.caseNumber) {
                existingDataMap.set(newItem.caseNumber, {
                    ...newItem,
                    id: null,
                    status: '待拍', // 【修正】更新狀態文字
                    finalPrice: null
                });
                newCount++;
            }
        });
        console.log(`資料合併完成：更新了 ${updateCount} 筆案件，新增了 ${newCount} 筆案件。`);

        // --- 步驟 4: 寫回完整資料 ---
        const finalDataArray = Array.from(existingDataMap.values());
        fs.writeFileSync(jsonOutputPath, JSON.stringify({ data: finalDataArray }, null, 2));
        console.log(`格式化後的 JSON 資料已成功儲存至暫存區，總計 ${finalDataArray.length} 筆案件。`);
        
        console.log(`正在將 ${jsonOutputPath} 上傳到儲存桶 ${BUCKET_NAME}...`);
        await bucket.upload(jsonOutputPath, { destination: JSON_OUTPUT_FILENAME });
        console.log('檔案已成功上傳至 Cloud Storage。');

    } finally {
        if (browser) {
            await browser.close();
            console.log('瀏覽器已關閉。');
        }
    }
}

function convertExcelToJson(filePath) {
    if (!fs.existsSync(filePath)) { throw new Error(`找不到 Excel 檔案: ${filePath}`); }
    const workbook = xlsx.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    return xlsx.utils.sheet_to_json(worksheet, { header: 1 });
}

function formatMovableData(rawData) {
    const formattedList = [];
    let headerRow = [];
    let dataStartIndex = -1;
    for (let i = 0; i < rawData.length; i++) {
        const row = rawData[i].map(cell => String(cell).trim());
        if (row.includes('拍賣日期') && row.includes('法院名稱')) {
            headerRow = row;
            dataStartIndex = i + 1;
            break;
        }
    }
    if (dataStartIndex === -1) {
        console.warn('在 Excel 中找不到預期的欄位標題列，可能為空檔案。');
        return { data: [] };
    }
    const colIndexes = {
        auctionDate: headerRow.indexOf('拍賣日期'),
        court: headerRow.indexOf('法院名稱'),
        caseInfo: headerRow.indexOf('案號股別'),
        name: headerRow.indexOf('動產名稱'),
        quantity: headerRow.indexOf('數量'),
        remarks: headerRow.indexOf('備註')
    };
    for (let i = dataStartIndex; i < rawData.length; i++) {
        const row = rawData[i];
        if (!row || row.length === 0 || !row[colIndexes.court]) continue;
        const caseInfo = (row[colIndexes.caseInfo] || '').toString();
        const caseMatch = caseInfo.match(/^(.*?)\s*(\S*股)?$/);
        formattedList.push({
            auctionDate: row[colIndexes.auctionDate] || 'N/A',
            court: row[colIndexes.court] || 'N/A',
            caseNumber: caseMatch ? (caseMatch[1] || 'N/A') : caseInfo,
            division: caseMatch ? (caseMatch[2] || '') : '',
            name: row[colIndexes.name] || 'N/A',
            quantity: row[colIndexes.quantity] || 'N/A',
            remarks: row[colIndexes.remarks] || '',
        });
    }
    return { data: formattedList };
}

// 主執行流程
scrapeMovableData()
    .then(() => {
        console.log('動產爬蟲任務成功完成！');
        process.exit(0);
    })
    .catch(error => {
        console.error('動產爬蟲任務執行失敗:', error);
        process.exit(1);
    });

