import path from "node:path";

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function shellActivation(directory) {
  return `if [ -z "\${_nocdn_nvim_temp_dir-}" ] || nvim_temp_deactivate; then
  _nocdn_nvim_temp_dir=${quote(directory)}
  export PATH="$_nocdn_nvim_temp_dir/bin\${PATH+":$PATH"}"

  nvim_temp_deactivate() {
    local _path=":\${PATH-}:" _entry=":$_nocdn_nvim_temp_dir/bin:"
    /bin/rm -rf -- "$_nocdn_nvim_temp_dir" || return
    case $_path in
      *"$_entry"*)
        _path="\${_path%%"$_entry"*}:\${_path#*"$_entry"}"
        _path="\${_path#:}"
        export PATH="\${_path%:}"
        ;;
    esac
    unset _nocdn_nvim_temp_dir
    unset -f nvim_temp_deactivate
  }
  printf '%s\\n' 'Neovim is ready. Run nvim_temp_deactivate to remove it before exiting.' >&2
else
  false
fi
`;
}

export function nvimWrapper(directory) {
  const editor = path.join(directory, "neovim", "bin", "nvim");
  return `#!/bin/sh
unset VIM VIMRUNTIME VIMINIT EXINIT MYVIMRC MYVIMDIR NVIM_APPNAME NVIM_LOG_FILE
export XDG_CONFIG_HOME=${quote(path.join(directory, "config"))}
export XDG_DATA_HOME=${quote(path.join(directory, "data"))}
export XDG_STATE_HOME=${quote(path.join(directory, "state"))}
export XDG_CACHE_HOME=${quote(path.join(directory, "cache"))}
export XDG_CONFIG_DIRS="$XDG_CONFIG_HOME" XDG_DATA_DIRS="$XDG_DATA_HOME"
exec ${quote(editor)} "$@"
`;
}
