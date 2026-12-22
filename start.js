const fs = require('fs');
const path = require('path');
let c = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

function rep(find, text) {
    if (!find.test(c)) throw new Error('Patch failed: ' + find);
    c = c.replace(find, () => text);
}

rep(/const BOT_TOKEN = process\.env\.BOT_TOKEN;/,
    "const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();");

rep(/function welcomeKb\(\) \{[\s\S]*?\n\}/, `function welcomeKb() {
    return { inline_keyboard: [
        [{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }],
        [{ text: '💸 Payment Channel', url: CHANNEL_PAYOUTS.url }]
    ] };
}`);

rep(/const vs = await verifyUserNow\(chatId\);\s*if \(vs === 'OK'\) await sendWelcome[^\n]*\n\s*else await sendJoinPrompt[^\n]*/,
    "await sendWelcome(chatId, welcomeKb());\n                verifyUserNow(chatId).catch(() => {});");

rep(/if \(!tu \|\| !tu\.id\) return/,
    "if (!tu) console.log('initData fail, length:', String(req.headers['x-init-data'] || '').length);\n        if (!tu || !tu.id) return");

fs.writeFileSync(path.join(__dirname, 'server.patched.js'), c);
require('./server.patched.js');
