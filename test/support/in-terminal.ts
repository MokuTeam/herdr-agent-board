// Preloaded into a `board resume` a test runs (`inTerminal`, sandbox.ts): it takes its pipes for a
// terminal, as the pane's shell gives it one. Without a terminal it starts nothing (#1496).
import tty from 'node:tty'

tty.isatty = () => true
