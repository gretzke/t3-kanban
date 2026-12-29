import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// The kanban command inherits this too, so that the git config of this Mac has no effect.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Demo',
  GIT_AUTHOR_EMAIL: 'you@example.com',
  GIT_COMMITTER_NAME: 'Demo',
  GIT_COMMITTER_EMAIL: 'you@example.com',
})

/** A real git repo with the branch main. */
export class GitRepo {
  readonly folder: string

  constructor(folder: string) {
    this.folder = folder
    this.git('init', '-q', '-b', 'main')
  }

  git(...args: string[]): string {
    return execFileSync('git', ['-C', this.folder, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  }

  write(path: string, content: string): void {
    const file = join(this.folder, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }

  /** Commits these files with new content and returns the hash. */
  commit(subject: string, ...paths: string[]): string {
    for (const path of paths) this.write(path, `${subject}\n`)
    this.git('add', '-A')
    this.git('commit', '-q', '--allow-empty', '-m', subject)
    return this.git('rev-parse', 'HEAD')
  }
}
