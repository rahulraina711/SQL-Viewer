// Regenerates js/sample.js from the files in samples/ (run: node tools-build-sample.js)
const fs = require('fs');
const path = require('path');
const order = ['sample-procedure.sql', 'usp_GetStoreTotals.sql', 'usp_LogRejection.sql', 'views_and_triggers.sql'];
const files = order.map(name => ({ name, sql: fs.readFileSync(path.join(__dirname, 'samples', name), 'utf8') }));
fs.writeFileSync(path.join(__dirname, 'js', 'sample.js'),
  '// Generated from samples/*.sql by tools-build-sample.js — embedded so the app works when opened from disk.\n' +
  'window.SQL_VIEWER_SAMPLES = ' + JSON.stringify(files) + ';\n');
console.log('wrote js/sample.js with', files.length, 'files');
