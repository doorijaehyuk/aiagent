// 새 콘솔 창 안에서 실행되는 러너 (setup.ts 가 `cmd /c start` 로 띄움).
// 인자: base64(JSON {title, file, args, note, display}) 하나.
// 셸 없이 대상 명령을 실행하고 결과를 보여 준 뒤 Enter 를 기다린다.
const fs = require('node:fs');
const tty = require('node:tty');
const { spawn } = require('node:child_process');

// 서버가 stdio 를 NUL 로 물려준 채 `start` 가 호출되면 표준 핸들이 새 콘솔이 아닌 NUL 을 가리킨다.
// 그러면 창이 바로 닫히고 대화형 로그인도 불가능하므로 이 창의 콘솔(CONIN$/CONOUT$)을 직접 연다.
let inFd = 0;
let outFd = 1;
if (process.platform === 'win32' && !(process.stdin.isTTY && process.stdout.isTTY)) {
  try {
    inFd = fs.openSync('\\\\.\\CONIN$', 'r+');
    outFd = fs.openSync('\\\\.\\CONOUT$', 'r+');
  } catch {
    /* 콘솔이 없으면 그대로 진행 */
  }
}
const say = (s) => {
  try {
    fs.writeSync(outFd, s + '\n');
  } catch {
    /* 무시 */
  }
};

let spec;
try {
  spec = JSON.parse(Buffer.from(process.argv[2] || '', 'base64').toString('utf8'));
} catch (e) {
  say('잘못된 실행 인자입니다: ' + e.message);
  process.exit(1);
}
process.title = spec.title;
say('=== ' + spec.title + ' ===');
if (spec.note) say(spec.note);
say('> ' + spec.display + '\n');

function waitAndExit(msg, code) {
  say('\n' + msg);
  let input;
  try {
    input = tty.isatty(inFd) ? new tty.ReadStream(inFd) : process.stdin;
  } catch {
    input = process.stdin;
  }
  input.resume();
  input.once('data', () => process.exit(code));
  input.once('end', () => process.exit(code));
}

const child = spawn(spec.file, spec.args, { stdio: [inFd, outFd, outFd], windowsHide: false });
child.on('error', (e) => waitAndExit('실패: ' + e.message + '\nEnter 를 누르면 창이 닫힙니다.', 1));
child.on('exit', (code) => {
  if (code === 0) waitAndExit('완료 — 이 창을 닫아도 됩니다. (Enter 를 누르면 닫힙니다)', 0);
  else waitAndExit('실패 (종료 코드 ' + code + '). 위 메시지를 확인하세요. Enter 를 누르면 창이 닫힙니다.', 1);
});
