# Preserve the user's interactive startup configuration, then report the local directory.
if [[ -f ~/.bashrc ]]; then source ~/.bashrc; fi
if [[ -f /data/lwt/sf_data/env.sh ]]; then source /data/lwt/sf_data/env.sh; fi
shopt -s checkwinsize 2>/dev/null || true
__lwt_orig_ps1="${PS1:-\\u@\\h:\\w\\$ }"
__lwt_report_directory() {
    local LC_ALL=C text="$PWD" encoded='' char index byte __lwt_sz __lwt_cols
    for ((index=0; index<${#text}; index++)); do
        char="${text:index:1}"
        case "$char" in
            [a-zA-Z0-9/._~-]) encoded+="$char" ;;
            *) printf -v byte '%d' "'$char"; printf -v char '%%%02X' "$((byte & 255))"; encoded+="$char" ;;
        esac
    done
    printf '\033]7;file://%s\007' "$encoded"
    __lwt_sz="$(stty size 2>/dev/null || true)"
    __lwt_cols="${__lwt_sz##* }"
    if [[ ! "$__lwt_cols" =~ ^[0-9]+$ || "$__lwt_cols" -le 0 ]]; then
        __lwt_cols="${COLUMNS:-80}"
    fi
    if (( __lwt_cols <= 72 )); then
        PS1='\[\e[90m\]\u@\h:\w\[\e[0m\]\n\$ '
    else
        PS1="$__lwt_orig_ps1"
    fi
    # OSC 7 目录上报始终发出（即使存在后台任务），133;A 仅表示提示符空闲可安全注入。
    if [[ -z "$(jobs -pr)" ]]; then printf '\033]133;A\007'; fi
}
if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
    PROMPT_COMMAND+=(__lwt_report_directory)
else
    PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }__lwt_report_directory"
fi
