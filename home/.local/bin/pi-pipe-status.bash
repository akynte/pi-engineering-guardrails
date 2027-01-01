# Sourced through BASH_ENV by pi-bash-capped, for the one shell that runs a Pi bash-tool command.
# Reports a failure that a pipeline hid from $?, && and the tool's own exit code.
#
# Why (a private project, Dec 2026): `go test ... | tail -15; echo "EXIT=$?"` prints EXIT=0 under a real
# FAIL, because $? is tail's. About 50 recorded results show both, although AGENTS.md warns about it.
# Bash skips BASH_ENV, and so this file, when stdin is a socket; Pi's bash tool uses /dev/null. Nothing here changes a command, its output on stdout or any exit code (unlike pipefail,
# which would break `grep x | head && next`); it only writes a line to stderr.
#
# Quiet on purpose: SIGPIPE (141, `x | head`), and status 1 of search/compare tools ("no match").
# Not seen: pipelines inside functions, ( ), $( ) or scripts. PI_PIPE_STATUS=0 disables.
unset BASH_ENV
__pi_pend=() __pi_prev=0 __pi_st=0 __pi_u= __pi_said=0

# $1: status list; rest: the simple commands that ran in that pipeline, as far as known.
__pi_tell() {
	local IFS=' ' i cmd name sure=1 src
	local -a st=($1)
	shift
	local n=${#st[@]}
	# A compound part ( ... ), { ...; }, while ... is not announced, so names may be off by one.
	src=${BASH_EXECUTION_STRING//[[:space:]]/}
	case $src in *')|'*|*'}|'*|*'done|'*|*'fi|'*|*'esac|'*|*'|('*|*'|{'*|*'|while'*|*'|until'*|*'|for'*|*'|if'*|*'|case'*) sure=0 ;; esac
	(( $# == n )) || sure=0
	for (( i = 0; i < n - 1; i++ )); do
		(( st[i] == 0 || st[i] == 141 )) && continue
		cmd=${@:i+1:1}
		cmd=${cmd%%$'\n'*}
		if (( st[i] == 1 )); then
			name=${cmd%% *}
			case ${name##*/} in grep|egrep|fgrep|zgrep|rg|ugrep|diff|cmp|test|\[|pgrep|jq|which|command) continue ;; esac
			case $cmd in 'git diff'*|'git grep'*|'git -C '*' diff'*|'git -C '*' grep'*) continue ;; esac
		fi
		(( ++__pi_said > 8 )) && continue
		(( ${#cmd} > 100 )) && cmd="${cmd:0:100}..."
		if (( sure )); then cmd="\`$cmd\`"; else cmd="part $((i + 1)) of a $n-part pipe"; fi
		printf 'pi-shell: HIDDEN FAILURE: %s exited %s, but its output was piped, so $? and && saw only the end of the pipe (%s).\n' "$cmd" "${st[i]}" "${st[n-1]}" >&2
	done
}

# $1: PIPESTATUS as this trap found it; $2: the command about to run, or __pi_exit at the end.
# A new status list means a pipeline of m parts just ended: the last m pending commands are its parts.
# Older pending ones ran without changing the list, so they repeated the previous result.
__pi_step() {
	local IFS=' ' end=0
	local -a st=($1) old=($__pi_prev)
	local m=${#st[@]} k=${#old[@]} p=${#__pi_pend[@]} rest i
	case $2 in *__pi_exit*) end=1 ;; esac
	if [[ $1 != "$__pi_prev" ]] || (( end )); then
		if [[ $1 == "$__pi_prev" ]]; then rest=$p; else rest=$(( p > m ? p - m : 0 )); fi
		if (( k > 1 )); then
			for (( i = rest % k; i + k <= rest; i += k )); do __pi_tell "$__pi_prev" "${__pi_pend[@]:i:k}"; done
		fi
		if [[ $1 != "$__pi_prev" ]] && (( m > 1 )); then __pi_tell "$1" "${__pi_pend[@]:rest}"; fi
		__pi_pend=() __pi_prev=$1
	fi
	# for/case/select headers are announced but are not part of any pipeline.
	case $2 in *__pi_exit*|'for '*|'case '*|'select '*) ;; *) __pi_pend+=("$2") ;; esac
	return 0
}
# One assignment first: every later command would overwrite PIPESTATUS and $_ ; the last one restores $_.
# Under `set -x` the hook removes itself instead of filling the trace.
# The last branch is the fast path: no pipeline just ended and none ended before it (about 10 us).
trap '__pi_st="${PIPESTATUS[@]}" __pi_u=$_
case "$-:$__pi_st:$__pi_prev" in
	*x*) trap - DEBUG ;;
	*" "*) __pi_step "$__pi_st" "$BASH_COMMAND" ;;
	*) if (( ${#__pi_pend[@]} > 64 )); then __pi_pend=("${__pi_pend[@]: -32}"); fi; __pi_pend+=("$BASH_COMMAND") ;;
esac
: "$__pi_u"' DEBUG
trap '__pi_st="${PIPESTATUS[@]}"; case $- in *x*) ;; *) __pi_step "$__pi_st" __pi_exit ;; esac' EXIT
