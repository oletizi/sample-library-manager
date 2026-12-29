/** Puts the coverage of the parallel jobs of a GitHub run together, for the badges: node test/merge-coverage.js <folder>. */
const fs = require('node:fs')
const path = require('node:path')
// These come with jest, which makes its own reports with them.
const {createCoverageMap} = require('istanbul-lib-coverage')
const {createContext} = require('istanbul-lib-report')
const reports = require('istanbul-reports')

const [folder] = process.argv.slice(2)
if (!folder) {
    throw new Error('Name the folder with the coverage of all parts')
}
const files = fs.readdirSync(folder, {recursive: true, encoding: 'utf8'}).filter(name => path.basename(name) === 'coverage-final.json')
if (files.length === 0) {
    throw new Error(`There is no coverage-final.json in ${folder}`)
}
const coverageMap = createCoverageMap({})
files.forEach(name => coverageMap.merge(JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'))))
reports.create('json-summary').execute(createContext({dir: 'coverage', coverageMap}))
console.log(`Coverage of ${files.length} parts, in % of lines: ${coverageMap.getCoverageSummary().lines.pct}`)
