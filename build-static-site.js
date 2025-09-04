const ejs = require('ejs');
const fs = require('fs-extra'); // 使用 fs-extra 強化檔案操作
const path = require('path');

// --- 設定 ---
const AUCTION_DATA_PATH = path.resolve(__dirname, './movableAuctionData.json'); // 指定要讀取的資料來源
const TEMPLATE_PATH = path.resolve(__dirname, './case-template.ejs');
const OUTPUT_DIR = path.resolve(__dirname, './dist'); // 所有靜態頁面將生成於此

/**
 * 清理案號中的特殊字元，使其適用於檔名
 * @param {string} caseNumber - 原始案號
 * @returns {string} - 清理後的檔名
 */
function sanitizeCaseNumber(caseNumber) {
    return caseNumber.replace(/[\s/\\?%*:|"<>]/g, '-');
}

async function buildSite() {
    try {
        console.log('開始生成靜態網站...');

        // 1. 清理並建立輸出目錄
        await fs.emptyDir(OUTPUT_DIR);
        console.log(`輸出目錄 ${OUTPUT_DIR} 已清空。`);

        // 2. 讀取樣板與資料
        const template = await fs.readFile(TEMPLATE_PATH, 'utf-8');
        const auctionData = await fs.readJson(AUCTION_DATA_PATH);

        if (!auctionData.data || !Array.isArray(auctionData.data)) {
            throw new Error('JSON 資料格式不正確。');
        }

        const allCases = auctionData.data;
        console.log(`找到 ${allCases.length} 筆案件資料，準備生成頁面...`);

        // 3. 遍歷每一筆案件，生成 HTML 檔案
        for (const caseData of allCases) {
            if (!caseData.caseNumber || caseData.caseNumber === 'N/A') continue;

            const htmlContent = ejs.render(template, caseData);
            const fileName = `${sanitizeCaseNumber(caseData.caseNumber)}.html`;
            const filePath = path.join(OUTPUT_DIR, fileName);

            await fs.outputFile(filePath, htmlContent);
            console.log(` -> 已生成頁面: ${fileName}`);
        }

        console.log('靜態網站生成完畢！');
        
    } catch (error) {
        console.error('生成網站時發生錯誤:', error);
        process.exit(1);
    }
}

buildSite();