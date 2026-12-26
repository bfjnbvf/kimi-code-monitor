import { verifyCatalogs } from './lib/catalogs.mjs';
import { verifyReleasesSha256Sums } from './lib/sha256sums.mjs';
verifyCatalogs(process.cwd());
verifyReleasesSha256Sums({ root: process.cwd() });
console.log('独立技能、六个组件和发行校验清单一致');
