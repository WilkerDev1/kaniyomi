/**
 * Last resort for a render error: without it React unmounts the whole app and leaves a blank
 * window. It logs the crash (written to disk at once) and offers to go on. It uses no context:
 * the provider itself may be what failed.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { describeError, log } from '@/lib/diagnostics';
import { withReason } from '@/lib/plainErrors';
import { TextButton } from '@/views/settings/kit';
import { EXPORT_CONTENTS, exportLogs } from '@/views/settings/logExport';

interface State {
  failed: boolean;
  exporting: boolean;
  /** How the export went. */
  result: string | null;
}

export class RootErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false, exporting: false, result: null };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const component = /at (\w+)/.exec(info.componentStack ?? '')?.[1];
    const described = describeError(error);
    // The component stack says where in the tree; the JS stack is usually minified.
    const cause = new Error(info.componentStack?.trim().slice(0, 2_000) || error.message);
    log.error('ui', 'ui.render_crash', `Error al dibujar la interfaz: ${error.message}`, { 'code.function': component }, Object.assign(new Error(error.message, { cause }), { stack: described.stack }), { crash: true });
  }

  /** Straight to the core: neither Ajustes nor the toasts may be there. */
  private exportLogs = async (): Promise<void> => {
    this.setState({ exporting: true, result: null });
    const result = await exportLogs().catch((err: unknown) => withReason('No se pudieron exportar', err));
    this.setState({ exporting: false, result });
  };

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      // `m-auto` centres it when it fits and, unlike `justify-center`, lets it be scrolled whole when it does not.
      <div role="alert" className="k-scroll flex h-dvh overflow-y-auto bg-[var(--md-surface)] text-[var(--md-on-surface)]">
        <div className="m-auto flex w-full flex-col items-center gap-4 px-8 pt-[calc(var(--safe-top)+24px)] pb-[calc(var(--safe-bottom)+24px)] text-center">
          <h1 className="font-[inherit] text-[24px] leading-8 font-normal">Algo ha fallado</h1>
          <p className="max-w-[420px] text-[14px] leading-5 text-[var(--md-on-surface-variant)]">
            Kaniyomi ha encontrado un error y no puede mostrar esta pantalla. Tu biblioteca y tu progreso están a salvo.
          </p>
          <p className="max-w-[420px] text-[14px] leading-5 text-[var(--md-on-surface-variant)]">Si se repite, exporta los registros para encontrar la causa. {EXPORT_CONTENTS}.</p>
          <div className="flex flex-wrap justify-center gap-2">
            <TextButton onClick={() => this.setState({ failed: false, result: null })}>Reintentar</TextButton>
            <TextButton busy={this.state.exporting} onClick={() => void this.exportLogs()}>
              Exportar registros
            </TextButton>
            <TextButton filled onClick={() => window.location.reload()}>
              Recargar la app
            </TextButton>
          </div>
          <p role="status" className="min-h-5 max-w-[420px] text-[14px] leading-5 break-words text-[var(--md-on-surface-variant)]">
            {this.state.result}
          </p>
        </div>
      </div>
    );
  }
}
