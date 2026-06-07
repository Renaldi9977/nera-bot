'use strict';

/**
 * Clean logger — output rapi di Termux
 * Format: [HH:MM:SS] icon  Pesan  key=value key=value
 */

const LEVELS = { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 };

const C = {
  reset:  '\x1b[0m',  dim:    '\x1b[2m',  bold: '\x1b[1m',
  red:    '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m',
  cyan:   '\x1b[36m', gray:   '\x1b[90m', white: '\x1b[37m',
  blue:   '\x1b[34m', magenta:'\x1b[35m',
};

const STYLE = {
  fatal: { icon: '💀', color: C.red + C.bold },
  error: { icon: '❌', color: C.red          },
  warn:  { icon: '⚠️ ', color: C.yellow       },
  info:  { icon: '  ', color: C.white         },
  debug: { icon: '··', color: C.gray          },
};

// Kunci data yang ditampilkan inline (sisanya dibuang supaya tidak rame)
const SHOW_KEYS = new Set([
  'model','models','ownerIds','changes','command','event','preset',
  'rawQuery','searchQuery','intent','query','step','count',
  'attempt','reason','err','error','source','feature',
]);

const logLevel = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;

function render(level, data, msg) {
  if (LEVELS[level] > logLevel) return null;

  const now = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

  const s    = STYLE[level];
  const time = `${C.gray}${now}${C.reset}`;
  const text = `${s.color}${msg}${C.reset}`;

  // Kumpulkan data relevan
  let extra = '';
  if (data && typeof data === 'object') {
    const parts = [];
    for (const k of SHOW_KEYS) {
      if (data[k] === undefined) continue;
      let v = data[k];
      if (k === 'err' || k === 'error') v = v?.message || String(v);
      else if (Array.isArray(v))        v = v.slice(0, 3).join(', ');
      else if (typeof v === 'object')   v = JSON.stringify(v).substring(0, 60);
      parts.push(`${C.cyan}${k}${C.reset}${C.gray}=${v}${C.reset}`);
    }
    if (parts.length) extra = '  ' + parts.join('  ');
  }

  return `${time} ${s.icon} ${text}${extra}`;
}

function makeLogger() {
  const obj = {};
  for (const level of Object.keys(LEVELS)) {
    obj[level] = (dataOrMsg, msg) => {
      let data = null, message = '';
      if (typeof dataOrMsg === 'string') { message = dataOrMsg; }
      else { data = dataOrMsg; message = msg || ''; }

      const line = render(level, data, message);
      if (!line) return;
      (level === 'error' || level === 'fatal' ? process.stderr : process.stdout)
        .write(line + '\n');
    };
  }
  return obj;
}

module.exports = makeLogger();
