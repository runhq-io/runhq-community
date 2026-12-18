import ts from 'typescript';
const cfg = ts.readConfigFile('tsconfig.json', ts.sys.readFile).config;
const parsed = ts.parseJsonConfigFileContent(cfg, ts.sys, '.');
const prog = ts.createProgram(parsed.fileNames, parsed.options);
const r = prog.emit();
const diag = ts.getPreEmitDiagnostics(prog).concat(r.diagnostics)
  .filter(d => !d.file?.fileName?.includes('.test.'));
if (diag.length) {
  diag.forEach(d => console.error(ts.flattenDiagnosticMessageText(d.messageText, '\n')));
  process.exit(1);
} else {
  console.log('Build success');
}
