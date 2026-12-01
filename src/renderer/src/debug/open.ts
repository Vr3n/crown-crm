import { invoke } from '@tauri-apps/api/core'
import { toast } from 'sonner'

/**
 * Opens the debugger in its own window.
 *
 * The window is created in Rust, which keeps the entry point a real file
 * (`debug.html`) rather than a hash on the app URL, and lets the command focus
 * an existing window instead of stacking duplicates.
 */
export async function openDebugWindow(): Promise<void> {
  try {
    await invoke('open_debug_window')
  } catch (error) {
    toast.error('Could not open the data flow debugger', {
      description: error instanceof Error ? error.message : String(error)
    })
  }
}
