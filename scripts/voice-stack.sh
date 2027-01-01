# shellcheck shell=bash
# Docker voice stack for the bash launcher: local-speech-server + pi-web-voice.
#
# Mirrors how run.ps1 runs the stack: the browser talks to the pi-web-voice
# gateway on $UI_PORT (default 7860), which proxies the sandbox's pi-web
# published on $PI_WEB_HOST_PORT and injects the Voice Dock extension (the
# bottom-bar mic, the version-info "i" button) into pi-web's HTML.

# shellcheck source=common.sh disable=SC1091
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

: "${VOICE_NETWORK:=my-pi-voice}"
: "${SPEECH_IMAGE:=ghcr.io/zubtsov/local-speech-server:latest}"
: "${VOICE_IMAGE:=ghcr.io/zubtsov/pi-web-voice:latest}"
: "${SPEECH_VOLUME:=my-pi-speech-data}"
: "${VOICE_VOLUME:=my-pi-voice-data}"
: "${SPEECH_PORT:=7900}"
: "${STT_MODEL:=tinyasr}"
: "${TTS_ENGINE:=piper}"
: "${NO_GPU:=0}"

# Both :latest voice images are multi-arch (linux/amd64 and linux/arm64), so
# Docker pulls the native image by default. Only :whisper-cuda is linux/amd64.
: "${VOICE_PLATFORM:=}"

is_amd64_host() {
  case "$(uname -m)" in
    x86_64 | amd64) return 0 ;;
    *) return 1 ;;
  esac
}

# Container-name component of a sandbox name (run.ps1 lowercases and replaces
# every character outside [a-z0-9_.-] with "-").
sandbox_slug() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_.-]/-/g'
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\r'/}"
  s="${s//$'\n'/ }"
  printf '%s' "$s"
}

# ,"key":"value" for a JSON object, or nothing when the value is empty.
json_string_field() {
  [ -n "$2" ] || return 0
  printf ',"%s":"%s"' "$1" "$(json_escape "$2")"
}

docker_container_running() {
  [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null || true)" = "true" ]
}

# Host port bound to a container port ("7860/tcp"); empty when not published.
docker_container_host_port() {
  docker inspect --format "{{(index (index .NetworkSettings.Ports \"$2\") 0).HostPort}}" "$1" 2>/dev/null || true
}

docker_container_cmd_has() { # container flag value
  case "$(docker inspect --format '{{json .Config.Cmd}}' "$1" 2>/dev/null || true)" in
    *"\"$2\",\"$3\""*) return 0 ;;
    *) return 1 ;;
  esac
}

docker_container_on_network() { # container network
  case "$(docker inspect --format '{{json .NetworkSettings.Networks}}' "$2" 2>/dev/null || true)" in
    *"\"$1\":"*) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_container_on_network() { # network container
  docker_container_on_network "$1" "$2" && return 0
  log "Connecting container '$2' to Docker network '$1'"
  docker network connect "$1" "$2" >/dev/null
}

ensure_docker_network() {
  docker network inspect "$1" >/dev/null 2>&1 && return 0
  log "Creating Docker network '$1'"
  docker network create "$1" >/dev/null
}

ensure_docker_volume() {
  docker volume inspect "$1" >/dev/null 2>&1 && return 0
  log "Creating Docker volume '$1'"
  docker volume create "$1" >/dev/null
}

is_tiny_asr_model() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')" in
    tinyasr | tiny-asr | telegram-tinyasr | telegram/tinyasr | telegrammessenger/tinyasr) return 0 ;;
    *) return 1 ;;
  esac
}

host_has_nvidia_gpu() {
  command -v nvidia-smi >/dev/null 2>&1 || return 1
  nvidia-smi --query-gpu=name --format=csv,noheader >/dev/null 2>&1
}

speech_image_for_stt_model() {
  if ! is_tiny_asr_model "$STT_MODEL" && [ "$SPEECH_IMAGE" = "ghcr.io/zubtsov/local-speech-server:latest" ]; then
    printf '%s' "ghcr.io/zubtsov/local-speech-server:whisper-cuda"
    return 0
  fi
  printf '%s' "$SPEECH_IMAGE"
}

ensure_speech_container() { # container image
  local name="$1" image="$2" wants_gpu=0 use_gpu=0 started=0 platform="$VOICE_PLATFORM" platform_flag=""
  if [ -z "$platform" ] && [[ "$image" == *whisper-cuda* ]] && ! is_amd64_host; then
    platform="linux/amd64"
  fi
  if [ -n "$platform" ]; then platform_flag="--platform=$platform"; fi
  if docker_container_running "$name" &&
    [ "$(docker_container_host_port "$name" 7900/tcp)" = "$SPEECH_PORT" ] &&
    http_up "http://127.0.0.1:$SPEECH_PORT/healthz"; then
    ensure_container_on_network "$VOICE_NETWORK" "$name"
    log "Attaching to running local-speech-server container '$name' on http://127.0.0.1:$SPEECH_PORT"
    return 0
  fi
  if ! is_tiny_asr_model "$STT_MODEL" || [[ "$image" == *cuda* ]]; then
    wants_gpu=1
  fi
  if [ "$wants_gpu" = "1" ] && [ "$NO_GPU" != "1" ] && host_has_nvidia_gpu; then
    use_gpu=1
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  if [ "$use_gpu" = "1" ]; then
    log "Starting local-speech-server container on http://127.0.0.1:$SPEECH_PORT with host GPU (STT=$STT_MODEL, TTS=$TTS_ENGINE, volume=$SPEECH_VOLUME)"
    if docker run -d --rm \
      ${platform_flag:+"$platform_flag"} \
      --cap-drop=ALL \
      --security-opt=no-new-privileges:true \
      --name "$name" \
      --network "$VOICE_NETWORK" \
      -p "127.0.0.1:${SPEECH_PORT}:7900" \
      -v "${SPEECH_VOLUME}:/data" \
      --gpus all \
      "$image" --stt-model "$STT_MODEL" --tts-engine "$TTS_ENGINE" >/dev/null; then
      started=1
    else
      warn "GPU passthrough failed; retrying local-speech-server container on CPU"
      docker rm -f "$name" >/dev/null 2>&1 || true
    fi
  fi
  if [ "$started" = "0" ]; then
    log "Starting local-speech-server container on http://127.0.0.1:$SPEECH_PORT on CPU (STT=$STT_MODEL, TTS=$TTS_ENGINE, volume=$SPEECH_VOLUME)"
    docker run -d --rm \
      ${platform_flag:+"$platform_flag"} \
      --cap-drop=ALL \
      --security-opt=no-new-privileges:true \
      --name "$name" \
      --network "$VOICE_NETWORK" \
      -p "127.0.0.1:${SPEECH_PORT}:7900" \
      -v "${SPEECH_VOLUME}:/data" \
      "$image" --stt-model "$STT_MODEL" --tts-engine "$TTS_ENGINE" >/dev/null ||
      die "Could not start local-speech-server container ($image)"
  fi
}

ensure_voice_gateway() { # container speech-container pi-web-host-port components-env-file
  local name="$1" env_file="$4" platform_flag=""
  local pi_web_url="http://host.docker.internal:$3" speech_url="http://$2:7900"
  if [ -n "$VOICE_PLATFORM" ]; then platform_flag="--platform=$VOICE_PLATFORM"; fi
  if docker_container_running "$name" &&
    [ "$(docker_container_host_port "$name" 7860/tcp)" = "$UI_PORT" ] &&
    docker_container_cmd_has "$name" --pi-web-url "$pi_web_url" &&
    docker_container_cmd_has "$name" --speech-server-url "$speech_url" &&
    http_up "http://127.0.0.1:$UI_PORT/healthz"; then
    ensure_container_on_network "$VOICE_NETWORK" "$name"
    log "Attaching to running pi-web-voice container '$name' on http://127.0.0.1:$UI_PORT"
    return 0
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  log "Starting pi-web-voice container '$name' on http://127.0.0.1:$UI_PORT"
  docker run -d --rm \
    ${platform_flag:+"$platform_flag"} \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --name "$name" \
    --network "$VOICE_NETWORK" \
    --add-host=host.docker.internal:host-gateway \
    --env-file "$env_file" \
    -p "127.0.0.1:${UI_PORT}:7860" \
    -v "${VOICE_VOLUME}:/data" \
    "$VOICE_IMAGE" \
    --pi-web-url "$pi_web_url" \
    --sandbox-label "$SANDBOX" \
    --speech-server-url "$speech_url" \
    --stt-model "$STT_MODEL" \
    --tts-engine "$TTS_ENGINE" >/dev/null ||
    die "Could not start pi-web-voice container ($VOICE_IMAGE)"
}

set_yaml_version() {
  local file="$REPO_ROOT/set.yaml"
  [ -f "$file" ] || return 0
  sed -n 's/^version:[[:space:]]*"\{0,1\}\([^"[:space:]]*\)"\{0,1\}[[:space:]]*$/\1/p' "$file" | head -1
}

kit_image_label() { # image label
  local value
  value="$(docker image inspect --format "{{index .Config.Labels \"$2\"}}" "$1" 2>/dev/null || true)"
  [ "$value" = "<no value>" ] && value=""
  printf '%s' "$value"
}

sandbox_pi_web_version() {
  printf '%s\n' 'const fs=require("fs");const os=require("os");const path=require("path");let v="";for(const f of ["/opt/pi-web/node_modules/@agegr/pi-web/package.json",path.join(os.homedir(),".pi-web-voice-pi-web/node_modules/@agegr/pi-web/package.json")]){try{v=JSON.parse(fs.readFileSync(f,"utf8")).version||"";if(v)break}catch{}}process.stdout.write(v);' |
    sbx exec -i --no-progress "$1" bash -lc 'node' 2>/dev/null | tr -d '\r\n' || true
}

# The host side of the pi-web-voice "Versions" dialog: kit, pi-web and pi
# versions plus the launcher's git state (run.ps1 Get-HostComponentsJson).
host_components_json() { # sandbox-name kit-ref
  local sandbox_name="$1" kit="$2" repo="https://github.com/zubtsov/docker-sbx-my-pi" pipeline
  pipeline="$repo/actions/workflows/publish.yml"
  local version kit_image="" kit_digest="" kit_created=""
  local oci_source="" oci_revision="" oci_created="" oci_version=""
  local pi_web_version="" pi_agent_version=""
  local launcher_commit="" launcher_ref="" build_source="remote"
  local my_pi sbx_pi_web pi_web pi_agent launcher json

  version="$(set_yaml_version)"
  if [ -n "$kit" ] && [ ! -d "$kit" ]; then
    kit_image="$kit"
    kit_digest="$(docker image inspect --format '{{json .RepoDigests}}' "$kit" 2>/dev/null | grep -o 'sha256:[0-9a-f]\{64\}' | head -1 || true)"
    kit_created="$(docker image inspect --format '{{.Created}}' "$kit" 2>/dev/null || true)"
    oci_source="$(kit_image_label "$kit" org.opencontainers.image.source)"
    oci_revision="$(kit_image_label "$kit" org.opencontainers.image.revision)"
    oci_created="$(kit_image_label "$kit" org.opencontainers.image.created)"
    oci_version="$(kit_image_label "$kit" org.opencontainers.image.version)"
  fi
  if [ -n "$sandbox_name" ]; then
    pi_web_version="$(sandbox_pi_web_version "$sandbox_name")"
    pi_agent_version="$(sbx exec --no-progress "$sandbox_name" pi --version 2>/dev/null | tr -d '\r' | head -1 || true)"
  fi
  launcher_commit="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  launcher_ref="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  [ "$launcher_ref" = "HEAD" ] && launcher_ref=""
  [ -n "$launcher_commit" ] && build_source="source"

  my_pi="{\"label\":\"My-Pi Sandbox Kit\",\"status\":\"ok\",\"repo_url\":\"$repo\",\"pipeline_url\":\"$pipeline\""
  my_pi="$my_pi$(json_string_field docker_image "$kit_image")"
  my_pi="$my_pi$(json_string_field version "$version")"
  my_pi="$my_pi$(json_string_field docker_digest "$kit_digest")"
  my_pi="$my_pi$(json_string_field built_at "$kit_created")}"
  json="{\"my-pi\":$my_pi"

  case "$oci_source" in
    *docker-sbx-pi-web*)
      sbx_pi_web="{\"label\":\"Pi Web Mixin (sbx-pi-web)\",\"status\":\"ok\",\"docker_image\":\"ghcr.io/zubtsov/sbx-pi-web\",\"repo_url\":\"https://github.com/zubtsov/docker-sbx-pi-web\",\"pipeline_url\":\"https://github.com/zubtsov/docker-sbx-pi-web/actions/workflows/publish.yml\""
      sbx_pi_web="$sbx_pi_web$(json_string_field git_commit "$oci_revision")"
      sbx_pi_web="$sbx_pi_web$(json_string_field built_at "$oci_created")"
      sbx_pi_web="$sbx_pi_web$(json_string_field docker_tag "$oci_version")}"
      json="$json,\"sbx-pi-web\":$sbx_pi_web"
      ;;
  esac

  if [ -n "$pi_web_version" ]; then
    pi_web="{\"label\":\"@agegr/pi-web\",\"status\":\"ok\",\"repo_url\":\"https://www.npmjs.com/package/@agegr/pi-web\""
    pi_web="$pi_web$(json_string_field version "$pi_web_version")}"
    json="$json,\"pi-web\":$pi_web"
  fi
  if [ -n "$pi_agent_version" ]; then
    pi_agent="{\"label\":\"Pi Coding Agent\",\"status\":\"ok\""
    pi_agent="$pi_agent$(json_string_field version "$pi_agent_version")}"
    json="$json,\"pi-agent\":$pi_agent"
  fi

  launcher="{\"label\":\"Host Launcher (docker-sbx-my-pi)\",\"status\":\"ok\",\"build_source\":\"$build_source\",\"repo_url\":\"$repo\",\"pipeline_url\":\"$pipeline\""
  launcher="$launcher$(json_string_field version "$version")"
  launcher="$launcher$(json_string_field git_commit "$launcher_commit")"
  launcher="$launcher$(json_string_field git_ref "$launcher_ref")}"
  json="$json,\"docker-sbx-my-pi\":$launcher}"

  printf '%s' "$json"
}

write_components_env_file() { # sandbox kit-ref -> prints the env-file path
  local file
  file="$(mktemp "${TMPDIR:-/tmp}/my-pi-voice-components.XXXXXX")"
  printf 'PI_WEB_VOICE_COMPONENTS_JSON=%s\n' "$(host_components_json "$1" "$2")" >"$file"
  printf '%s' "$file"
}

wait_for_voice_gateway() {
  local _
  for _ in $(seq 1 120); do
    if http_up "http://127.0.0.1:$UI_PORT/healthz"; then
      return 0
    fi
    sleep 0.5
  done
  die "pi-web-voice gateway did not become reachable at http://127.0.0.1:$UI_PORT (docker logs ${VOICE_CONTAINER_NAME:-pi-web-voice})"
}

# Starts, or attaches to, the speech container and the pi-web-voice gateway.
# Inputs: SANDBOX, REPO_ROOT, KIT, UI_PORT, PI_WEB_HOST_PORT.
start_voice_stack() {
  require_cmd docker
  docker info >/dev/null 2>&1 ||
    die "Docker is not reachable; start Docker or set VOICE=0 to run Pi Web without the Voice gateway"
  local slug image env_file
  slug="$(sandbox_slug "$SANDBOX")"
  SPEECH_CONTAINER_NAME="my-pi-speech-$slug"
  VOICE_CONTAINER_NAME="my-pi-voice-$slug"
  ensure_docker_network "$VOICE_NETWORK"
  ensure_docker_volume "$SPEECH_VOLUME"
  ensure_docker_volume "$VOICE_VOLUME"
  image="$(speech_image_for_stt_model)"
  if [ "$image" != "$SPEECH_IMAGE" ]; then
    log "STT model '$STT_MODEL' requires faster-whisper; using image '$image' (sharing volume '$SPEECH_VOLUME')"
  fi
  ensure_speech_container "$SPEECH_CONTAINER_NAME" "$image"
  env_file="$(write_components_env_file "$SANDBOX" "$KIT")"
  ensure_voice_gateway "$VOICE_CONTAINER_NAME" "$SPEECH_CONTAINER_NAME" "$PI_WEB_HOST_PORT" "$env_file"
  rm -f "$env_file"
  wait_for_voice_gateway
  log "Voice gateway '$VOICE_CONTAINER_NAME' reaches Pi Web at http://host.docker.internal:$PI_WEB_HOST_PORT (speech '$SPEECH_CONTAINER_NAME')"
}
