/** Starts a lab in a process of its own, tells its SSH config, and then waits to be killed. */
import {createSshLab} from "./ssh-lab"

void createSshLab().then(({ssh}) => {
    process.stdout.write(`${ssh[2]}\n`)
    setInterval(() => undefined, 1000)
})
