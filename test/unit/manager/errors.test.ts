import {ManagerError} from "@/manager/errors"

test('carries a code and details', () => {
    const e = new ManagerError('BAD_PATH', 'Not allowed', ['../x'])
    expect(e).toBeInstanceOf(Error)
    expect([e.code, e.message, e.details]).toEqual(['BAD_PATH', 'Not allowed', ['../x']])
})
