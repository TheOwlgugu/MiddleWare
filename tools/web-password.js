const { randomBytes, scryptSync } = require('node:crypto');
const { readFileSync } = require('node:fs');

const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (password.length < 12 || password.length > 256) {
    console.error('请输入 12 至 256 个字符的密码。');
    process.exitCode = 1;
} else {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64);
    console.log(`WEB_PASSWORD_HASH=${salt.toString('hex')}:${hash.toString('hex')}`);
}
