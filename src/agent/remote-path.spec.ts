import { unwrapRemotePath } from './remote-path';

describe('unwrapRemotePath', () => {
  it('desembrulha /api/remote/<id>/<resto> para /api/<resto>', () => {
    expect(unwrapRemotePath('/api/remote/ab12cd34/services/X/stop')).toBe(
      '/api/services/X/stop',
    );
    expect(unwrapRemotePath('/api/remote/ab12cd34/fs/list')).toBe(
      '/api/fs/list',
    );
  });

  it('id sem resto vira /api/', () => {
    expect(unwrapRemotePath('/api/remote/ab12cd34')).toBe('/api/');
  });

  it('caminho que não é do proxy devolve null', () => {
    expect(unwrapRemotePath('/api/services/scan')).toBeNull();
    expect(unwrapRemotePath('/api/remotex/a/b')).toBeNull();
  });
});
