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
const JSON_FILENAME = 'auctionData.json';
// ---------------------------------------------------------

puppeteer.use(StealthPlugin());

const storage = new Storage({
    projectId: PROJECT_ID,
    keyFilename: './key.json'
});
const bucket = storage.bucket(BUCKET_NAME);
const downloadPath = path.resolve('/tmp');
const jsonOutputPath = path.resolve('/tmp', JSON_FILENAME);

/**
 * 這是爬蟲的主要函式，負責所有資料抓取和處理的任務
 */
async function scrapeData() {
    let browser;
    try {
        // --- 步驟 1: 讀取 GCS 上的舊資料 ---
        console.log(`正在從 GCS 下載現有的 ${JSON_FILENAME}...`);
        let existingDataMap = new Map();
        try {
            const data = await bucket.file(JSON_FILENAME).download();
            const parsedData = JSON.parse(data.toString());
            if (Array.isArray(parsedData.data)) {
                parsedData.data.forEach(item => {
                    if(item.caseNumber && item.caseNumber !== 'N/A') {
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
        console.log(`[Puppeteer] 正在直接前往目標網頁: ${targetUrl}`);
        await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 180000 });
        console.log('網頁已成功載入。');
        const exportUrl = 'https://aomp109.judicial.gov.tw/judbp/wkw/WHD1A02/EXPORT.htm';
        const formData = new URLSearchParams({'proptype': 'C51C52', 'saletype': '1'});
        console.log('正在向後端請求匯出 Excel...');
        const exportResponse = await page.evaluate(async (url, data) => {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: data
            });
            return response.json();
        }, exportUrl, formData.toString());
        const fileName = exportResponse.data;
        if (!fileName) throw new Error('無法從後端獲取 Excel 檔案名稱。');
        console.log(`成功獲取檔案名稱: ${fileName}`);
        const downloadUrl = 'https://aomp109.judicial.gov.tw/judbp/wkw/WHD1A02/DOWNLOAD';
        console.log(`正在下載 Excel 檔案: ${fileName}`);
        const client = await page.target().createCDPSession();
        await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadPath });
        await page.evaluate((url, fileName) => {
            const form = document.createElement('form');
            form.method = 'POST';
            form.action = url;
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = 'fileName';
            input.value = fileName;
            form.appendChild(input);
            document.body.appendChild(form);
            form.submit();
        }, downloadUrl, fileName);
        const expectedFilePath = path.join(downloadPath, fileName);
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
        
        // --- 步驟 3: 重組與合併 ---
        const newGroupedData = formatAndGroupData(rawJsonData);
        console.log(`從網站上抓取並分組為 ${newGroupedData.size} 筆獨立案件。`);
        
        let updateCount = 0;
        let newCount = 0;

        newGroupedData.forEach((newItem, caseNumber) => {
            if (existingDataMap.has(caseNumber)) {
                const oldItem = existingDataMap.get(caseNumber);
                existingDataMap.set(caseNumber, {
                    ...oldItem,
                    ...newItem,
                    status: '待拍', // 【修正】更新狀態文字
                    finalPrice: null
                });
                updateCount++;
            } else {
                existingDataMap.set(caseNumber, {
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
        await bucket.upload(jsonOutputPath, { destination: JSON_FILENAME });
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
    return xlsx.utils.sheet_to_json(worksheet, { raw: true });
}

function formatAndGroupData(rawData) {
    const caseGroupMap = new Map();

    rawData.forEach(item => {
        const courtKey = findKey(item, '法院名稱');
        const dateInfoKey = findKey(item, '拍賣日期');
        const addressInfoKey = findKey(item, ['房屋地址', '土地坐落']);
        const priceKey = findKey(item, '總拍賣底價');
        const handoverKey = findKey(item, '點交');
        let caseInfoRaw = '';
        for (const key in item) {
            const value = String(item[key]);
            if (/\d{2,3}\S+?字第\d+號/.test(value)) {
                caseInfoRaw = value;
                break;
            }
        }
        
        const caseMatch = caseInfoRaw.match(/^(.*?)\s*(\(.*\)|（.*）|\S*股)?$/);
        const caseNumber = caseMatch ? (caseMatch[1] || 'N/A') : 'N/A';
        if (caseNumber === 'N/A') return;

        const division = caseMatch ? (caseMatch[2] || '').replace(/[()（）]/g, '') : '';
        const dateInfo = (item[dateInfoKey] || '').split('\n');
        const addressInfo = (item[addressInfoKey] || ''); 
        const price = parseInt(String(item[priceKey] || '0').replace(/,/g, ''), 10) || null;
        let areaInPing = null;
        const areaMatch = addressInfo.match(/(\d+(\.\d+)?)\s*坪/);
        if (areaMatch) { areaInPing = parseFloat(areaMatch[1]) || null; }
        let city = 'N/A', district = 'N/A', type = '未知';
        const addressString = addressInfo.split('\n')[0] || '';
        if (addressInfo.includes('土地拍賣底價')) { type = '土地'; } 
        else if (addressInfo.includes('建物拍賣底價')) { type = '建物'; }
        const cityMatchFromAddress = addressString.match(/^(.*?[市縣])(.*?[鄉鎮市區])/);
        if (cityMatchFromAddress) {
            city = cityMatchFromAddress[1];
            district = cityMatchFromAddress[2];
        } else if (item[courtKey]) {
            const courtName = item[courtKey];
            const cityMatchFromCourt = courtName.match(/臺灣(\S\S)地方法院/);
            if (cityMatchFromCourt) { city = cityMatchFromCourt[1] + '市'; }
        }
        city = city.replace(/台/g, '臺').trim();
        district = district.trim();
        const propertyItem = { type: type, address: addressString, area: areaInPing };

        if (caseGroupMap.has(caseNumber)) {
            caseGroupMap.get(caseNumber).items.push(propertyItem);
        } else {
            const newCase = {
                court: item[courtKey] || 'N/A',
                caseNumber: caseNumber,
                division: division,
                auctionDate: dateInfo[0] || 'N/A',
                auctionCount: parseInt(dateInfo[1]?.replace('第', '').replace('拍', '')) || null,
                city: city,
                district: district,
                price: price,
                handover: (item[handoverKey] === '點交'),
                items: [propertyItem]
            };
            caseGroupMap.set(caseNumber, newCase);
        }
    });
    return caseGroupMap;
}

function findKey(item, substrings) {
    const keys = Array.isArray(substrings) ? substrings : [substrings];
    const itemKeys = Object.keys(item);
    for (const key of itemKeys) {
        const normalizedKey = key.replace(/\s/g, ''); 
        for (const sub of keys) { if (normalizedKey.includes(sub)) { return key; } }
    }
    return undefined;
}

// 主執行流程
scrapeData()
    .then(() => {
        console.log('爬蟲任務成功完成！');
        process.exit(0);
    })
    .catch(error => {
        console.error('爬蟲任務執行失敗:', error);
        process.exit(1);
    });

