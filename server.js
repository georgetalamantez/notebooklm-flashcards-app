const express = require('express');
const { exec, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const util = require('util');
const execPromise = util.promisify(exec);

const app = express();
const PORT = 8005;

app.use(express.static('public'));

const NOTEBOOKLM_EXEC = `"C:\\Users\\Owner\\AppData\\Roaming\\Python\\Python314\\Scripts\\notebooklm.exe"`;

// Create logs directory
const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir);
}

// Convert JSON to CSV manually
function convertJsonToCsv(jsonPath, csvPath) {
    if (!fs.existsSync(jsonPath)) return;
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    let csvData = 'Front,Back\n';
    
    // Properly escape csv fields
    const escapeCsv = (str) => `"${(str || '').replace(/"/g, '""')}"`;

    if (data.cards && Array.isArray(data.cards)) {
        for (const card of data.cards) {
            csvData += `${escapeCsv(card.front)},${escapeCsv(card.back)}\n`;
        }
    }
    fs.writeFileSync(csvPath, csvData, 'utf8');
}

app.get('/api/process', async (req, res) => {
    // Server-Sent Events setup
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Create a new log file for this run
    const sessionLogFile = path.join(logDir, `run_${Date.now()}.log`);

    const writeToLogFile = (message) => {
        const timestamp = new Date().toISOString();
        fs.appendFileSync(sessionLogFile, `[${timestamp}] ${message}\n`, 'utf8');
    };

    const sendEvent = (action, message) => {
        // Log everything sent to UI into the file as well
        if (action === 'log' || action === 'error' || action === 'complete' || action === 'start_file' || action === 'finish_file' || action === 'debug') {
            writeToLogFile(`${action.toUpperCase()}: ${message}`);
        }
        res.write(`data: ${JSON.stringify({ action, message })}\n\n`);
    };

    async function runCmd(cmd, silenceOutput = false, timeoutMs = 600000) {
        writeToLogFile(`EXEC: ${cmd}`);
        try {
            const result = await execPromise(cmd, { 
                timeout: timeoutMs,
                env: { ...process.env, PYTHONIOENCODING: 'utf8' }
            });
            if (result.stdout && !silenceOutput) {
                writeToLogFile(`STDOUT:\n${result.stdout}`);
                const lines = result.stdout.trim().split('\n');
                for (let line of lines) {
                    if (line) sendEvent('debug', line);
                }
            }
            if (result.stderr && !silenceOutput) {
                writeToLogFile(`STDERR:\n${result.stderr}`);
                const lines = result.stderr.trim().split('\n');
                for (let line of lines) {
                    if (line) sendEvent('debug', `[stderr] ${line}`);
                }
            }
            return result;
        } catch (err) {
            writeToLogFile(`CMD FAILED: ${err.message}`);
            if (err.stdout) { 
                writeToLogFile(`STDOUT (Fail):\n${err.stdout}`); 
                sendEvent('debug', err.stdout.trim()); 
            }
            if (err.stderr) { 
                writeToLogFile(`STDERR (Fail):\n${err.stderr}`); 
                sendEvent('debug', `[Process Error Output] ${err.stderr.trim()}`); 
            }
            throw err;
        }
    }

    try {
        const folderPath = req.query.folderPath;
        const difficulty = req.query.difficulty;
        const quantity = req.query.quantity;

        if (!fs.existsSync(folderPath)) {
            throw new Error(`Folder does not exist: ${folderPath}`);
        }

        const files = fs.readdirSync(folderPath);
        const pdfFiles = files.filter(f => f.toLowerCase().endsWith('.pdf'));

        if (pdfFiles.length === 0) {
            sendEvent('error', 'No PDF files found in the specified folder.');
            res.end();
            return;
        }

        sendEvent('log', `Found ${pdfFiles.length} PDF(s). Setting up NotebookLM context...`);
        sendEvent('log', `Detailed logs are being saved to: ${sessionLogFile}`);

        // Create a temporary notebook for processing
        const notebookName = `Auto Process ${Date.now()}`;
        const createOut = await runCmd(`${NOTEBOOKLM_EXEC} create "${notebookName}"`);
        
        // Extract Notebook ID using regex from stdout
        const nbMatch = createOut.stdout.match(/Created notebook:\s*([a-z0-9\-]+)/i);
        let notebookId = '';
        if (nbMatch && nbMatch[1]) {
            notebookId = nbMatch[1];
            sendEvent('log', `Created Notebook Context: ${notebookId}`);
            await runCmd(`${NOTEBOOKLM_EXEC} use ${notebookId}`);
        } else {
            sendEvent('log', `Failed to parse Notebook ID optimally, falling back to current context.`);
        }

        let successCount = 0;
        let failedFiles = [];

        for (const pdfName of pdfFiles) {
            try {
                const pdfPath = path.join(folderPath, pdfName);
                sendEvent('start_file', pdfName);
                
                // 1. Upload
                sendEvent('log', `[Step 1/5] Uploading ${pdfName} to NotebookLM...`);
                const addOut = await runCmd(`${NOTEBOOKLM_EXEC} source add "${pdfPath}"`);
                
                // Wait for source indexing
                const sourceMatch = addOut.stdout.match(/Added source:\s*([a-z0-9\-]+)/i);
                let sourceId = null;
                if (sourceMatch && sourceMatch[1]) {
                    sourceId = sourceMatch[1];
                    sendEvent('log', `[Wait] Polling until NotebookLM finishes reading the PDF into memory (Timeout: 5m)...`);
                    // max 5 minutes wait for readiness, 320s Node timeout
                    await runCmd(`${NOTEBOOKLM_EXEC} source wait ${sourceId} --timeout 300`, false, 320000); 
                } else {
                    sendEvent('debug', `WARNING: Could not parse Source ID robustly. Generation may fail if it's not ready yet.`);
                }
                
                // 2. Generate flashcards
                sendEvent('log', `[Step 2/5] Generating flashcards... (This usually takes 1-5 minutes)`);
                let genCmd = `${NOTEBOOKLM_EXEC} generate flashcards --wait --retry 3`;
                if (difficulty) genCmd += ` --difficulty ${difficulty}`;
                if (quantity) genCmd += ` --quantity ${quantity}`;
                // 10 minutes Node timeout, 3 CLI retries
                await runCmd(genCmd, false, 600000);
                
                // 3. Download flashcards
                sendEvent('log', `[Step 3/5] Downloading flashcards JSON structure...`);
                const jsonPath = path.join(folderPath, `${pdfName}_cards.json`);
                await runCmd(`${NOTEBOOKLM_EXEC} download flashcards --format json "${jsonPath}"`);
                
                // 4. Convert CSV
                sendEvent('log', `[Step 4/5] Translating JSON format into CSV...`);
                const csvPath = path.join(folderPath, `${pdfName}_cards.csv`);
                convertJsonToCsv(jsonPath, csvPath);

                // Clean up JSON
                if (fs.existsSync(jsonPath)) {
                    fs.unlinkSync(jsonPath);
                }

                // 5. Delete source from notebook
                sendEvent('log', `[Step 5/5] Deleting ${pdfName} from notebook...`);
                if (sourceId) {
                    await runCmd(`${NOTEBOOKLM_EXEC} source delete ${sourceId} -y`);
                } else {
                    await runCmd(`${NOTEBOOKLM_EXEC} source delete-by-title "${pdfName}" -y`);
                }
                
                sendEvent('finish_file', `${pdfName} processed successfully! Output: ${pdfName}_cards.csv`);
                successCount++;
            } catch (err) {
                // Keep processing subsequent files!
                failedFiles.push(pdfName);
                sendEvent('file_error', `Skipped ${pdfName} due to error: ${err.message}`);
                console.error(`Error on file ${pdfName}:`, err);
            }
        }

        // Cleanup: remove temporary notebook
        if (notebookId) {
            sendEvent('log', `Cleaning up temporary notebook workspace...`);
            await runCmd(`${NOTEBOOKLM_EXEC} delete -n "${notebookId}" -y`);
        }

        let summaryMsg = `Processed ${pdfFiles.length} file(s).\nSuccessfully generated ${successCount} sets of flashcards.\nFailed: ${failedFiles.length} file(s).`;
        if (failedFiles.length > 0) {
            summaryMsg += `\n\nThe following files failed:\n- ` + failedFiles.join('\n- ');
        }
        sendEvent('complete', summaryMsg);

    } catch (e) {
        console.error(e);
        sendEvent('error', `Workflow stopped due to Error: ${e.message}`);
    }

    res.end();
});

let authProcess = null;

app.get('/api/auth/start', (req, res) => {
    if (authProcess && !authProcess.killed) {
        authProcess.kill();
    }
    
    authProcess = spawn(NOTEBOOKLM_EXEC, ['login'], { 
        shell: true, 
        env: { ...process.env, PYTHONIOENCODING: "utf8" } 
    });

    authProcess.on('exit', () => {
        authProcess = null;
    });

    res.json({ success: true });
});

app.post('/api/auth/confirm', (req, res) => {
    if (authProcess && !authProcess.killed) {
        authProcess.stdin.write('\n');
        res.json({ success: true, message: 'Authentication confirmed and saved.' });
    } else {
        res.status(400).json({ success: false, message: 'No active authentication process.' });
    }
});

app.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
});
