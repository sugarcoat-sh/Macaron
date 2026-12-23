import { MacaronError } from '@sugarcoat.sh/macaron-core';

export const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;
export type Shell = (typeof SHELLS)[number];

/** The scripts are small and never change with the commands: they ask Macaron each time. */
const SCRIPTS: Record<Shell, string> = {
  bash: `_macaron() {
  local line value
  COMPREPLY=()
  while IFS= read -r line; do
    value=\${line%%$'\\t'*}
    # Without an answer, bash offers files by itself.
    if [[ -n $value ]]; then COMPREPLY+=("$value"); fi
  done < <(macaron __complete bash "\${COMP_LINE:0:COMP_POINT}" 2>/dev/null)
  if [[ \${#COMPREPLY[@]} -eq 1 && \${COMPREPLY[0]} == *= ]]; then compopt -o nospace 2>/dev/null; fi
}
complete -o default -F _macaron macaron
`,
  zsh: `#compdef macaron
_macaron() {
  local line value description files=0
  local -a values
  while IFS= read -r line; do
    value=\${line%%$'\\t'*}
    description=\${line#*$'\\t'}
    if [[ -z $value ]]; then files=1; else values+=("\${value//:/\\\\:}\${description:+:$description}"); fi
  done < <(macaron __complete zsh "\${(@Q)words[2,CURRENT]}" 2>/dev/null)
  (( \${#values} )) && _describe -t values macaron values
  (( files )) && _files
}
if (( ! $+functions[compdef] )); then autoload -Uz compinit && compinit; fi
compdef _macaron macaron
`,
  fish: `function __macaron_complete
  set -l words (commandline -opc) (commandline -ct)
  for line in (macaron __complete fish $words[2..-1] 2>/dev/null)
    if string match -q \\t'*' -- $line
      __fish_complete_path (commandline -ct)
    else
      echo $line
    end
  end
end
complete -c macaron -f -a '(__macaron_complete)'
`,
  powershell: `Register-ArgumentCompleter -Native -CommandName macaron -ScriptBlock {
  param($word, $ast, $cursor)
  $line = $ast.ToString()
  $length = $cursor - $ast.Extent.StartOffset
  if ($length -gt $line.Length) { $line += ' ' } else { $line = $line.Substring(0, $length) }
  $env:MACARON_COMPLETE_LINE = $line
  try { $answer = macaron __complete powershell 2>$null } finally { Remove-Item Env:MACARON_COMPLETE_LINE }
  foreach ($entry in $answer) {
    $value, $description = $entry -split "\`t", 2
    if (-not $value) { [System.Management.Automation.CompletionCompleters]::CompleteFilename($word); continue }
    if (-not $description) { $description = $value }
    [System.Management.Automation.CompletionResult]::new($value, $value, 'ParameterValue', $description)
  }
}
`,
};

export const completionScript = (shell: Shell): string => SCRIPTS[shell];

/** The shell someone uses, as far as the environment says. */
export function detectShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Shell | undefined {
  const name = env.SHELL?.split(/[\\/]/)
    .at(-1)
    ?.replace(/\.exe$/, '');
  if (name === 'pwsh') return 'powershell';
  return SHELLS.find((shell) => shell === name) ?? (platform === 'win32' ? 'powershell' : undefined);
}

export function unknownShell(): MacaronError {
  return new MacaronError('MISSING_ARGUMENT', 'Could not tell which shell you use.', {
    suggestion: `Name it: ${SHELLS.join(', ')}.`,
  });
}
