import { useState } from 'react';
import type { FriendRecord } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { sendFriendRequest } from '@/lib/socialClient';
import { M3BottomSheet } from '@/components/m3';
import { CodeCard, OutlinedField, WideButton } from './SocialBits';
import { friendlyError } from './useCommunity';

export function AddFriendSheet({
  open,
  onClose,
  friendCode,
  onSent,
}: {
  open: boolean;
  onClose: () => void;
  friendCode: string;
  onSent: (rec: FriendRecord) => void;
}) {
  return (
    <M3BottomSheet open={open} onClose={onClose} title="Añadir un amigo">
      <AddFriendForm friendCode={friendCode} onSent={onSent} onClose={onClose} />
    </M3BottomSheet>
  );
}

function AddFriendForm({ friendCode, onSent, onClose }: { friendCode: string; onSent: (rec: FriendRecord) => void; onClose: () => void }) {
  const { toast } = useApp();
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async () => {
    if (!query.trim()) {
      setError('Escribe su usuario o su código');
      return;
    }
    setBusy(true);
    try {
      const rec = await sendFriendRequest(query);
      onSent(rec);
      toast(rec.status === 'accepted' ? `${rec.user.displayName} y tú ya sois amigos` : `Solicitud enviada a @${rec.user.username}`, 'success');
      onClose();
    } catch (e) {
      setError(
        friendlyError(e, {
          400: 'Ese código es el tuyo. Pídele el suyo a tu amigo.',
          404: 'No hay nadie con ese usuario o código.',
          409: 'Ya sois amigos.',
        }),
      );
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6 px-4 pb-2">
      <CodeCard title="Tu código de amigo" code={friendCode} hint="Pásaselo para que te encuentre." />
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void send();
        }}
      >
        <OutlinedField
          label="Su usuario o código"
          value={query}
          onChange={(v) => {
            setQuery(v);
            setError(null);
          }}
          error={error}
          placeholder="@usuario"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="send"
        />
        <WideButton type="submit" loading={busy}>
          Enviar solicitud
        </WideButton>
      </form>
    </div>
  );
}
