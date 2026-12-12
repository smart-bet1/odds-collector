export function csvFields(line: string) {
  const field = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y;
  const result = [];
  for (;;) {
    const token = field.exec(line);
    if (!token) throw new Error('Invalid CSV field');
    const [, quoted, plain, separator] = token;
    result.push(quoted === undefined ? (plain ?? '') : quoted.replaceAll('""', '"'));
    if (!separator) return result;
  }
}
