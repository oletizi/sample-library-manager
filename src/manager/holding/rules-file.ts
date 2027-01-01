import {ManagerError} from "@/manager/errors"
import {HoldRule, normaliseRules, Rules} from "@/manager/holding/rules"
import {isRecordablePath} from "@/manager/record"

const RULE = /^(hold|release) (".*")$/s

/**
 * The one text form of a machine's rules, which belongs to the format of the journal: a line for each rule, sorted by
 * folder. A machine without rules has no file, so there is no text for that.
 */
export function serializeRules(rules: Rules): string {
    return rules.map(({folder, held}) => `${held ? 'hold' : 'release'} ${JSON.stringify(folder)}\n`).join('')
}

function readFolder(quoted: string): unknown {
    try {
        return JSON.parse(quoted)
    } catch (e) {
        if (e instanceof SyntaxError) {
            return undefined
        }
        throw e
    }
}

/** Reads the rules of a machine, refusing any text that serializeRules would not write for rules in their one form. */
export function parseRules(machine: string, text: string): Rules {
    const bad = (reason: string) =>
        new ManagerError('BAD_RECORD', `Bad rules of the machine ${JSON.stringify(machine)}: ${reason}`, [machine])
    if (text === '') {
        throw bad('the text is empty, but a machine without rules has no file')
    }
    if (!text.endsWith('\n')) {
        throw bad('the last line has no line break')
    }
    const rules = text.slice(0, -1).split('\n').map((line): HoldRule => {
        const match = RULE.exec(line)
        const folder = match ? readFolder(match[2]) : undefined
        if (!match || typeof folder !== 'string') {
            throw bad(`${JSON.stringify(line)} is not a rule`)
        }
        if (folder !== '' && !isRecordablePath(folder)) {
            throw bad(`the folder ${JSON.stringify(folder)} is not a library path`)
        }
        return {folder, held: match[1] === 'hold'}
    })
    if (serializeRules(normaliseRules(rules)) !== text) {
        throw bad('the text is not in the exact form')
    }
    return rules
}
