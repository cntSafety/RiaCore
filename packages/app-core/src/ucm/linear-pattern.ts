/*
 * Copyright (c) Samir Sarkic and Simon Roth
 *
 * This file is part of RiaCore.
 *
 * RiaCore is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 */
/** Flat regular-expression subset evaluated as an NFA, never by JS backtracking. */
type Atom = { accepts: (value: string) => boolean; optional: boolean; repeat: boolean };

export function compileLinearPattern(pattern: string): (text: string) => boolean {
  if (typeof pattern !== 'string' || pattern.length > 256) throw new Error('UCM matches patterns are limited to 256 characters.');
  let position = 0;
  const anchoredStart = pattern.startsWith('^');
  if (anchoredStart) position++;
  let anchoredEnd = false;
  const atoms: Atom[] = [];
  const character = (): ((value: string) => boolean) => {
    if (position >= pattern.length) throw new Error('Incomplete UCM matches pattern.');
    const c = pattern[position++];
    if (c !== '\\') return value => value === c;
    const escaped = pattern[position++];
    if (escaped === undefined || /[0-9]/.test(escaped)) throw new Error('Backreferences and incomplete escapes are not supported.');
    if (escaped === 'd') return value => value >= '0' && value <= '9';
    if (escaped === 'w') return value => /^[A-Za-z0-9_]$/.test(value);
    if (escaped === 's') return value => ' \t\r\n\f\v'.includes(value);
    if ('\\.^$[]*+?()-{}'.includes(escaped)) return value => value === escaped;
    throw new Error(`Unsupported UCM matches escape '\\${escaped}'.`);
  };
  while (position < pattern.length) {
    if (pattern[position] === '$' && position === pattern.length - 1) { anchoredEnd = true; position++; break; }
    const c = pattern[position];
    let accepts: (value: string) => boolean;
    if (c === '.') { position++; accepts = value => value !== '\n' && value !== '\r'; }
    else if (c === '[') {
      position++;
      const negate = pattern[position] === '^';
      if (negate) position++;
      const alternatives: Array<(value: string) => boolean> = [];
      while (position < pattern.length && pattern[position] !== ']') {
        const start = position;
        const first = character();
        if (pattern[position] === '-' && pattern[position + 1] !== ']') {
          if (pattern[start] === '\\') throw new Error('Escaped class ranges are not supported.');
          const low = pattern[start]; position++;
          const high = pattern[position++];
          if (!high || high === '\\' || high < low) throw new Error('Invalid UCM matches character range.');
          alternatives.push(value => value >= low && value <= high);
        } else alternatives.push(first);
      }
      if (pattern[position++] !== ']' || alternatives.length === 0) throw new Error('Invalid UCM matches character class.');
      accepts = value => alternatives.some(test => test(value)) !== negate;
    } else {
      if ('()|{}^$*+?]'.includes(c)) throw new Error('UCM matches supports flat literals, classes, dot, anchors and * + ? only.');
      accepts = character();
    }
    const quantifier = pattern[position];
    if (quantifier === '+' || quantifier === '*' || quantifier === '?') position++;
    if (quantifier === '+') atoms.push({ accepts, optional: false, repeat: false });
    atoms.push({ accepts, optional: quantifier === '*' || quantifier === '?' || quantifier === '+', repeat: quantifier === '*' || quantifier === '+' });
  }
  const closure = (input: Set<number>): Set<number> => {
    // Every epsilon transition moves forward, so one ordered pass suffices.
    for (let index = 0; index < atoms.length; index++) if (input.has(index) && atoms[index].optional) input.add(index + 1);
    return input;
  };
  return text => {
    if (text.length > 1024 * 1024) throw new Error('UCM matches input exceeds 1 MiB.');
    let active = closure(new Set([0]));
    if (active.has(atoms.length) && !anchoredEnd) return true;
    for (let offset = 0; offset < text.length; offset++) {
      const value = text[offset];
      if (!anchoredStart) active.add(0);
      closure(active);
      const next = new Set<number>();
      for (const index of active) {
        const atom = atoms[index];
        if (atom?.accepts(value)) {
          next.add(index + 1);
          if (atom.repeat) next.add(index);
        }
      }
      active = closure(next);
      if (active.has(atoms.length) && !anchoredEnd) return true;
    }
    if (!anchoredStart) active.add(0);
    return closure(active).has(atoms.length);
  };
}
