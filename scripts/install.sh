#!/bin/sh
# Install the Build bridge — the device daemon that runs coding agents on this
# machine. Published verbatim as a release asset and served from
# https://getbuild.ing/install.sh, so it is run as:
#
#   curl -fsSL https://getbuild.ing/install.sh | sh
#
# stdin is the curl pipe, so nothing here may prompt. The script prints its
# steps and verdict to stderr. Details wrap at 80 columns. Colour and bold
# require a terminal on stderr, an empty NO_COLOR and TERM other than dumb.
# stdout carries the pairing result and, on macOS, the LaunchAgent report.
# When stdout is redirected, success ends with `installed build-bridge <path>`.
#
# On Linux, the service keeps running after logout and starts at boot.
# The installer checks this setting and warns if it cannot turn it on.
# Uninstalling the service leaves the account setting alone.
# BUILD_BRIDGE_SKIP_LINGER=1 passes `build-bridge install-service --skip-linger`.
#
# Environment:
#   BUILD_BRIDGE_VERSION       `latest` (default) or `X.Y.Z`
#   BUILD_BRIDGE_INSTALL_DIR   where the binary lands (default ~/.local/bin)
#   BUILD_RELEASES_REPO        GitHub owner/name holding the release assets
#   BUILD_BRIDGE_SKIP_SERVICE  `1` stops after installing the binary
#   BUILD_BRIDGE_SKIP_LINGER   `1` leaves the Linux user's setting for
#                              running after logout alone
#   BRIDGE_WEB_URL, BRIDGE_API_URL  read as the bridge reads them, to name the
#                              web app the last line sends the person to
#
# Exit codes: 0 installed, 1 something failed, 2 unsupported platform.
set -eu

DEFAULT_REPO="ZechCodes/build-releases"
COSIGN_IDENTITY_REGEXP='^https://github\.com/ZechCodes/(build-web|build)/\.github/workflows/release\.yml@refs/tags/bridge-v'
COSIGN_ISSUER='https://token.actions.githubusercontent.com'
ASSET_PREFIX="build-bridge-"
CHECKSUMS="SHA256SUMS"
BUNDLE="SHA256SUMS.sigstore.json"

REPO="${BUILD_RELEASES_REPO:-$DEFAULT_REPO}"
VERSION="${BUILD_BRIDGE_VERSION:-latest}"
INSTALL_DIR="${BUILD_BRIDGE_INSTALL_DIR:-$HOME/.local/bin}"
SKIP_SERVICE="${BUILD_BRIDGE_SKIP_SERVICE:-0}"
SKIP_LINGER="${BUILD_BRIDGE_SKIP_LINGER:-0}"

say() {
    printf '%s\n' "$*" >&2
}

# The escape sequences, or nothing: decided once, so every line below is
# written the same way whether or not it ends up styled.
if [ -t 2 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
    BOLD="$(printf '\033[1m')"
    STEP="$(printf '\033[1;34m')"
    ACT="$(printf '\033[1;33m')"
    GOOD="$(printf '\033[1;32m')"
    BAD="$(printf '\033[1;31m')"
    RESET="$(printf '\033[0m')"
else
    BOLD=""
    STEP=""
    ACT=""
    GOOD=""
    BAD=""
    RESET=""
fi

step() {
    say "${STEP}==>${RESET} $*"
}

# The step a person has to act on, set apart from the rest. What happens in
# it is the command's own to say.
action_step() {
    say ""
    say "${ACT}==> $1${RESET}"
}

# stdin broken between words into lines of at most $1 columns. A line that
# fits, or starts with spaces (a command to paste), is kept as it is; a word
# longer than a line gets one to itself. Plain shell, because an error can come
# before the tools are checked.
wrap() {
    while IFS= read -r w_text; do
        case "$w_text" in
            " "* | "")
                printf '%s\n' "$w_text"
                continue
                ;;
        esac
        if [ "${#w_text}" -le "$1" ]; then
            printf '%s\n' "$w_text"
            continue
        fi
        w_line=""
        set -f
        for w_word in $w_text; do
            if [ -z "$w_line" ]; then
                w_line="$w_word"
            elif [ $((${#w_line} + 1 + ${#w_word})) -gt "$1" ]; then
                printf '%s\n' "$w_line"
                w_line="$w_word"
            else
                w_line="$w_line $w_word"
            fi
        done
        set +f
        printf '%s\n' "$w_line"
    done
}

# Lines under a step or a verdict; each argument may itself span lines.
detail() {
    for d_text in "$@"; do
        printf '%s\n' "$d_text" | wrap 76 | while IFS= read -r d_line; do
            say "    $d_line"
        done
    done
}

# A verdict: its label, then the sentence after it, the overflow indented
# under it, all of it within 80 columns.
verdict() {
    v_label="$1"
    v_plain="$2"
    shift 2
    say ""
    printf '%s %s\n' "$v_plain" "$1" | wrap 76 | {
        IFS= read -r v_first
        say "${v_label}${v_first#"$v_plain"}"
        while IFS= read -r v_line; do
            say "    $v_line"
        done
    }
    shift
    detail "$@"
}

finish() {
    verdict "${GOOD}Done.${RESET}" "Done." "$@"
}

# An error says what went wrong, then the one thing to do next.
fail_with() {
    fw_status="$1"
    shift
    verdict "${BAD}Error:${RESET}" "Error:" "$@"
    exit "$fw_status"
}

fail() {
    fail_with 1 "$@"
}

# A path under $HOME as a person would type it, and as a shell line pasted
# into a profile would name it.
# shellcheck disable=SC2016 # the $HOME is shown, not expanded
in_home() {
    case "$1" in
        "$HOME"/*) printf '$HOME/%s\n' "${1#"$HOME"/}" ;;
        *) printf '%s\n' "$1" ;;
    esac
}

# A path under $HOME as a person would type it.
# shellcheck disable=SC2088 # the ~ is shown, not expanded
shown() {
    case "$1" in
        "$HOME"/*) printf '~/%s\n' "${1#"$HOME"/}" ;;
        *) printf '%s\n' "$1" ;;
    esac
}

# A path as a command pasted into a shell must name it: the ~ form while
# nothing in it needs quoting, else as shell_word gives it.
pasteable() {
    case "$1" in
        *[!A-Za-z0-9_./-]*) shell_word "$1" ;;
        *) shown "$1" ;;
    esac
}

# A path as one shell word that names it pasted into any shell. Under $HOME
# it starts from "$HOME", the rest in double quotes while nothing in it is
# special there ($, `, ", \, and ! to an interactive bash or zsh); anything
# else goes in single quotes, where nothing is.
# shellcheck disable=SC2016 # the $HOME is shown, not expanded
shell_word() {
    case "$1" in
        "$HOME"/*)
            sw_rest="${1#"$HOME"/}"
            case "$sw_rest" in
                *[\$\`\"\\!]*) printf '"$HOME"/%s\n' "$(single_quoted "$sw_rest")" ;;
                *) printf '"$HOME/%s"\n' "$sw_rest" ;;
            esac
            ;;
        *) single_quoted "$1" ;;
    esac
}

# The line that puts $1 on PATH, pasted into a profile or a shell.
# shellcheck disable=SC2016 # the $PATH is shown, not expanded
path_export() {
    case "$1" in
        *[!A-Za-z0-9_./-]*) printf 'export PATH=%s:"$PATH"\n' "$(shell_word "$1")" ;;
        *) printf 'export PATH="%s:$PATH"\n' "$(in_home "$1")" ;;
    esac
}

# $1 in single quotes, each ' in it closed, escaped and reopened as '\''.
single_quoted() {
    printf "'%s'\n" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# uname's answers, mapped to the four platform keys the release pipeline, the
# api and the web client all name a build by, and to the words a person reads.
detect_platform() {
    dp_os="$(uname -s)"
    dp_arch="$(uname -m)"
    case "$dp_os/$dp_arch" in
        Darwin/arm64) PLATFORM_KEY="macos-arm64" PLATFORM_NAME="macOS (arm64)" ;;
        Darwin/x86_64) PLATFORM_KEY="macos-x86_64" PLATFORM_NAME="macOS (x86_64)" ;;
        Linux/x86_64 | Linux/amd64) PLATFORM_KEY="linux-x86_64" PLATFORM_NAME="Linux (x86_64)" ;;
        Linux/aarch64 | Linux/arm64) PLATFORM_KEY="linux-aarch64" PLATFORM_NAME="Linux (arm64)" ;;
        *) fail_with 2 "unsupported platform $dp_os/$dp_arch" \
            "The Build bridge is built for macOS and Linux, on arm64 and x86_64." ;;
    esac
}

# Where the assets live: a named version pins its own release, `latest` follows
# GitHub's redirect, and both serve the same version-free asset names.
release_url() {
    if [ "$VERSION" = "latest" ]; then
        printf 'https://github.com/%s/releases/latest/download\n' "$REPO"
    else
        printf 'https://github.com/%s/releases/download/bridge-v%s\n' "$REPO" "$VERSION"
    fi
}

# Whether this machine has a command at all — asked of the tools the script
# cannot proceed without, and of the two it merely prefers.
has() {
    command -v "$1" > /dev/null 2>&1
}

need() {
    has "$1" || fail "$1 is required to install the Build bridge and is not on PATH." \
        "Install $1, then run the installer again."
}

fetch() {
    curl -fsSL --retry 3 -o "$2" "$1" || fail "could not download $1" \
        "Check your internet connection, then run the installer again."
}

expected_sum() {
    awk -v want="$1" '$2 == want { print $1; hit = 1; exit } END { exit !hit }' "$CHECKSUMS" \
        || fail "$CHECKSUMS from $SOURCE_URL lists no digest for $1, so it cannot be verified." \
            "Nothing was installed. Run the installer again later, or pin an earlier release with BUILD_BRIDGE_VERSION."
}

actual_sum() {
    if has sha256sum; then
        sha256sum "$1" | cut -d ' ' -f 1
    elif has shasum; then
        shasum -a 256 "$1" | cut -d ' ' -f 1
    else
        fail "neither sha256sum nor shasum is available, so $1 cannot be verified." \
            "Install either one, then run the installer again."
    fi
}

# Mandatory: a download that does not match the published digest is never
# installed, whatever the reason.
verify_checksum() {
    vc_want="$(expected_sum "$1")"
    vc_got="$(actual_sum "$1")"
    [ "$vc_want" = "$vc_got" ] || fail "$1 does not match its published checksum, so nothing was installed." \
        "Downloaded from $SOURCE_URL" \
        "expected $vc_want" \
        "got      $vc_got" \
        "Run the installer again; a download that keeps failing this check must not be installed by hand."
    step "Verified the download"
}

# Mandatory when cosign is installed, and silent when it is not: demanding
# cosign would make a signature the price of installing at all, the checksum
# above was taken from the file this would verify, and a missing optional tool
# is not news. cosign's own chatter is kept for the failure that needs it.
verify_signature() {
    has cosign || return 0
    vs_said="$(cosign verify-blob \
        --bundle "$BUNDLE" \
        --certificate-identity-regexp "$COSIGN_IDENTITY_REGEXP" \
        --certificate-oidc-issuer "$COSIGN_ISSUER" \
        "$CHECKSUMS" 2>&1)" || fail "the release signature did not verify, so nothing was installed." \
        "cosign checked $CHECKSUMS from $SOURCE_URL and said:" \
        "$vs_said" \
        "Do not install this download by hand. Run the installer again later."
    step "Verified the release signature"
}

install_runtime_launcher() {
    ir_status=0
    ./build-bridge install-runtime-launcher 2> runtime-launcher.stderr || ir_status=$?
    [ "$ir_status" = '0' ] && return 0
    ir_first=''
    ir_second=''
    {
        IFS= read -r ir_first
        IFS= read -r ir_second
    } < runtime-launcher.stderr || true
    if [ "$ir_status" = '2' ] && [ "$ir_first" = 'unknown command: install-runtime-launcher' ]; then
        case "$ir_second" in
            'usage: build-bridge '*)
                detail "This older bridge does not include the agent runtime launcher."
                return 0 ;;
        esac
    fi
    fail "could not install the agent runtime launcher"
}

runtime_launcher_is_foreign() {
    [ -L "$1" ] && return 0
    [ -f "$1" ] || return 0
    {
        IFS= read -r rf_first
        IFS= read -r rf_second
    } < "$1" || return 0
    [ "$rf_first" = '#!/bin/sh' ] || return 0
    case "$rf_second" in '# Agent runtime facade.'*) return 1 ;; esac
    return 0
}

publish_runtime_launcher() {
    [ -f .build-runtime/buildctl ] || return 0
    pl_directory="$INSTALL_DIR/.build-runtime"
    if [ -L "$pl_directory" ] || { [ -e "$pl_directory" ] && [ ! -d "$pl_directory" ]; }; then
        detail "runtime launcher destination is occupied; skipping"
        return 0
    fi
    mkdir -p "$pl_directory" || fail "could not create the agent runtime directory"
    pl_destination="$pl_directory/buildctl"
    if { [ -e "$pl_destination" ] || [ -L "$pl_destination" ]; } \
        && runtime_launcher_is_foreign "$pl_destination"; then
        detail "runtime launcher destination is occupied; skipping"
        return 0
    fi
    pl_temporary="$(mktemp "$pl_directory/.buildctl.XXXXXX")" \
        || fail "could not stage the agent runtime launcher"
    if ! { cp .build-runtime/buildctl "$pl_temporary" && chmod 0755 "$pl_temporary" \
        && mv "$pl_temporary" "$pl_destination"; }; then
        rm -f "$pl_temporary"
        fail "could not publish the agent runtime launcher"
    fi
}

restore_installation() {
    if [ "$ib_had_binary" = '1' ]; then
        mv previous-build-bridge "$ib_path" || fail "could not restore the previous bridge"
    else
        rm -f "$ib_path" || fail "could not remove the unrecorded bridge"
    fi
    if [ "$ib_had_marker" = '1' ]; then
        mv previous-install-marker "$ib_marker" || fail "could not restore the previous bridge provenance"
    else
        rm -f "$ib_marker" || fail "could not remove the unrecorded bridge provenance"
    fi
}

install_binary() {
    tar -xzf "$1" || fail "could not unpack $1 from $SOURCE_URL" "Run the installer again."
    [ -f build-bridge ] || fail "$1 from $SOURCE_URL does not contain a build-bridge binary" \
        "Run the installer again later, or pin an earlier release with BUILD_BRIDGE_VERSION."
    chmod 0755 build-bridge
    # Run only the verified candidate, before replacing any installed binary.
    # Its embedded wrapper is staged in this temporary working directory.
    install_runtime_launcher
    mkdir -p "$INSTALL_DIR" || fail "could not create $INSTALL_DIR" \
        "Set BUILD_BRIDGE_INSTALL_DIR to a directory you can write to, then run the installer again."
    ib_dir="$(cd "$INSTALL_DIR" && pwd -P)" || fail "could not resolve $INSTALL_DIR"
    case "$ib_dir" in *'
'*) fail "install path contains a newline" ;; esac
    ib_path="$ib_dir/build-bridge"
    ib_digest="$(actual_sum build-bridge)"
    ib_marker="$HOME/.build/installed-bridge"
    if [ -d "$ib_path" ] || [ -d "$ib_marker" ]; then
        fail "the installed bridge or provenance path is a directory"
    fi
    publish_runtime_launcher
    # The mode applies specifically to the new channel state root.
    # shellcheck disable=SC2174
    mkdir -p -m 700 "$HOME/.build" || fail "could not create $(shown "$HOME/.build")" \
        "Make your home directory writable, then run the installer again."
    umask 077
    ib_marker_stage="$(mktemp "$HOME/.build/.installed-bridge.XXXXXX")" \
        || fail "could not stage installed bridge provenance"
    printf '%s\n%s\n' "$ib_path" "$ib_digest" > "$ib_marker_stage" \
        || { rm -f "$ib_marker_stage"; fail "could not stage installed bridge provenance"; }
    ib_had_binary=0
    ib_had_marker=0
    if [ -e "$ib_path" ] || [ -L "$ib_path" ]; then
        cp -pP "$ib_path" previous-build-bridge || { rm -f "$ib_marker_stage"; fail "could not retain the previous bridge"; }
        ib_had_binary=1
    fi
    if [ -e "$ib_marker" ] || [ -L "$ib_marker" ]; then
        cp -pP "$ib_marker" previous-install-marker || { rm -f "$ib_marker_stage"; fail "could not retain the previous bridge provenance"; }
        ib_had_marker=1
    fi
    if ! mv build-bridge "$ib_path"; then
        restore_installation
        rm -f "$ib_marker_stage"
        fail "could not write $INSTALL_DIR/build-bridge"
    fi
    if ! mv "$ib_marker_stage" "$ib_marker"; then
        restore_installation
        rm -f "$ib_marker_stage"
        fail "could not publish installed bridge provenance"
    fi
    step "Installed to $(shown "$ib_path")"
    case ":$PATH:" in
        *":$INSTALL_DIR:"*) ;;
        *) detail "$(shown "$INSTALL_DIR") is not on your PATH. To run build-bridge by name, add it with:" \
            "  $(path_export "$INSTALL_DIR")" ;;
    esac
}

# The web app the bridge pairs with, found by the bridge's own rule
# (bridge/src/config.rs): BRIDGE_WEB_URL, else the api url, which is the web
# origin too unless BRIDGE_WEB_URL says otherwise. The bridge's pairing prompt
# links to the same address.
web_app_url() {
    wa_base="${BRIDGE_WEB_URL:-${BRIDGE_API_URL:-https://getbuild.ing}}"
    printf '%s/app\n' "${wa_base%/}"
}

# The api the bridge asks, by the same rule: BRIDGE_API_URL, else the default.
api_url() {
    printf '%s\n' "${BRIDGE_API_URL:-https://getbuild.ing}"
}

# What a pasted command starts with so it asks the api this run asked: a
# BRIDGE_API_URL the installer was given, as one shell word, else nothing. A
# command without it pasted into another shell asks the default api, and
# install-service would point the service there (#320).
api_prefix() {
    [ -n "${BRIDGE_API_URL:-}" ] || return 0
    printf 'BRIDGE_API_URL=%s ' "$(shell_word "$BRIDGE_API_URL")"
    # Put the executable and its options on a fresh line in recovery commands.
    [ "$dp_os" != Linux ] || printf '%s\n    ' "\\"
}

# `build-bridge pair`'s exit status when it kept this machine's identity
# because the api it asked is not known to have approved it (#320).
PAIR_STATUS_APPROVED_ELSEWHERE=3

# The Linux bridge returns one short logout result for the step below.
# Keep diagnostics separate so a failure gets one verdict and a useful reason.
start_service() {
    if [ "$dp_os" != Linux ]; then
        "$@"
        return
    fi
    ss_report="$("$@" 2>service.stderr)" || {
        ss_reason="$(cat service.stderr)"
        case "$ss_reason" in
            *'install failed: `systemctl '*)
                detail "Check your systemd user session with systemctl --user status." ;;
            *) detail "$ss_reason" ;;
        esac
        return 1
    }
    case "$ss_report" in
        "installed systemd user unit "*)
            # Older releases print unit paths and a hint, and leak symlink
            # messages on stderr. They never change the account setting.
            if [ "$SKIP_LINGER" = 1 ]; then
                step "Keep running after logout: skipped, as you asked."
            else
                step "Check whether the bridge will keep running after logout."
            fi
            detail "Run loginctl show-user \"\$USER\" -p Linger. If off, run loginctl enable-linger." ;;
        *)
            cat service.stderr >&2
            [ -z "$ss_report" ] || step "$ss_report" ;;
    esac
}

# Pairing blocks until the human approves the printed code in Build, and being
# paired is what the service install is gated on, so the two run in this order.
# Keep the approval prompt visible while the bridge waits for the browser.
enable_service() {
    es_bridge="$(shown "$1")"
    es_run="$(api_prefix)$(pasteable "$1")"
    es_linger_option=""
    if [ "$dp_os" = "Linux" ] && [ "$SKIP_LINGER" = "1" ]; then
        es_linger_option="--skip-linger"
    fi
    es_install="$es_run install-service${es_linger_option:+ $es_linger_option}"
    if [ "$SKIP_SERVICE" = "1" ]; then
        finish "The Build bridge is installed at $es_bridge." \
            "Pairing and the background service were skipped (BUILD_BRIDGE_SKIP_SERVICE=1)." \
            "When you are ready, run:" \
            "  $es_run pair" \
            "  $es_install"
        return 0
    fi
    # Let the Linux CLI leave the headings and final summary to this script.
    if [ "$dp_os" = Linux ]; then
        export BUILD_BRIDGE_INSTALLER=1
    fi
    action_step "Pairing with your Build account"
    es_status=0
    "$1" pair || es_status=$?
    case "$es_status" in
        0) ;;
        "$PAIR_STATUS_APPROVED_ELSEWHERE")
            fail "pairing stopped: $(api_url) did not approve this machine's identity, so it was kept." \
                "To set it aside and pair this machine with $(api_url), run:" \
                "  $es_run pair --retire" \
                "  $es_install" ;;
        *)
            fail "pairing did not finish. The bridge is installed." \
                "When you can approve it in Build, run:" \
                "  $es_run pair" \
                "  $es_install" ;;
    esac
    say ""
    step "Starting the background service"
    start_service "$1" install-service ${es_linger_option:+"$es_linger_option"} || fail "the background service could not be installed." \
        "Run it again:" \
        "  $es_install" \
        "Meanwhile, this runs the bridge in this terminal:" \
        "  $es_run serve"
    finish "The Build bridge is installed and running." \
        "Open $(web_app_url) to start using it."
}

main() {
    say "${BOLD}Build bridge installer${RESET}"
    say ""
    # The platform is decided first: a host this project does not build for is
    # told exactly that, rather than being sent to find a download tool it was
    # never going to need.
    detect_platform
    need curl
    need tar
    m_tarball="${ASSET_PREFIX}${PLATFORM_KEY}.tar.gz"
    SOURCE_URL="$(release_url)"
    m_workdir="$(mktemp -d)"
    trap 'rm -rf "$m_workdir"' EXIT INT TERM
    cd "$m_workdir" || fail "could not use the temporary directory $m_workdir" \
        "Set TMPDIR to a directory you can write to, then run the installer again."

    step "Downloading the Build bridge for $PLATFORM_NAME"
    fetch "$SOURCE_URL/$m_tarball" "$m_tarball"
    fetch "$SOURCE_URL/$CHECKSUMS" "$CHECKSUMS"
    fetch "$SOURCE_URL/$BUNDLE" "$BUNDLE"

    verify_checksum "$m_tarball"
    verify_signature
    install_binary "$m_tarball"
    enable_service "$INSTALL_DIR/build-bridge"

    [ -t 1 ] || printf 'installed build-bridge %s\n' "$INSTALL_DIR/build-bridge"
}

main "$@"
