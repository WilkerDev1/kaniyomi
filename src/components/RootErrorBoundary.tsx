/**
 * Last resort for a render error: without it React unmounts the whole app and leaves a blank
 * window. It logs the crash (written to disk at once) and offers to go on. It uses no context:
 * the provider itself may be what failed.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { describeError, log } from '@/lib/diagnostics';
import { TextButton } from '@/views/settings/kit';

export class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const component = /at (\w+)/.exec(info.componentStack ?? '')?.[1];
    const described = describeError(error);
    // The component stack says where in the tree; the JS stack is usually minified.
    const cause = new Error(info.componentStack?.trim().slice(0, 2_000) || error.message);
    log.error('ui', 'ui.render_crash', `Error al dibujar la interfaz: ${error.message}`, { 'code.function': component }, Object.assign(new Error(error.message, { cause }), { stack: described.stack }), { crash: true });
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="flex h-dvh flex-col items-center justify-center gap-4 bg-[var(--md-surface)] px-8 text-center text-[var(--md-on-surface)]">
        <h1 className="font-[inherit] text-[24px] leading-8 font-normal">Algo ha fallado</h1>
        <p className="max-w-[420px] text-[14px] leading-5 text-[var(--md-on-surface-variant)]">
          Kaniyomi ha encontrado un error y no puede mostrar esta pantalla. Tu biblioteca y tu progreso están a salvo. Si se repite, exporta los registros en Ajustes → Avanzado.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <TextButton onClick={() => this.setState({ failed: false })}>Reintentar</TextButton>
          <TextButton filled onClick={() => window.location.reload()}>
            Recargar la app
          </TextButton>
        </div>
      </div>
    );
  }
}
