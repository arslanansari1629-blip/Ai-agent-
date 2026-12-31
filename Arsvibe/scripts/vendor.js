/**
 * Copies the browser bundles of marked + prismjs from node_modules into
 * public/vendor so the frontend can use them with zero build step.
 * Run automatically after `npm install` (postinstall).
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const vendorDir = path.join(root, 'public', 'vendor');
fs.mkdirSync(vendorDir, { recursive: true });

// marked: markdown parser
const markedCopies = [['marked/marked.min.js', 'marked.min.js']];

// prismjs: syntax highlighting (core bundle includes markup, css, clike, javascript)
const prismCore = ['prismjs/prism.js', 'prism.js'];
const prismLangs = [
  'c', 'python', 'json', 'bash', 'sql', 'markdown', 'typescript',
  'go', 'rust', 'java', 'cpp', 'yaml', 'diff', 'csharp', 'php',
];
const prismThemes = [
  ['prismjs/themes/prism-okaidia.css', 'prism-okaidia.css'],
  ['prismjs/themes/prism-coy.css', 'prism-coy.css'],
];

let ok = true;
function copy(from, to) {
  const src = path.join(root, 'node_modules', from);
  const dest = path.join(vendorDir, to);
  try {
    if (!fs.existsSync(src)) throw new Error(`source not found: ${from}`);
    fs.copyFileSync(src, dest);
    console.log(`vendored ${from} -> public/vendor/${to}`);
  } catch (err) {
    console.error(`vendor: failed to copy ${from}: ${err.message}`);
    ok = false;
  }
}

for (const [from, to] of markedCopies) copy(from, to);
copy(prismCore[0], prismCore[1]);
for (const lang of prismLangs) copy(`prismjs/components/prism-${lang}.js`, `prism-${lang}.js`);
for (const [from, to] of prismThemes) copy(from, to);

if (!ok) process.exit(1);
console.log('vendor step done');
