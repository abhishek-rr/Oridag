interface Window {
  oridagDesktop?: {
    chooseFolder(current?: string): Promise<string | null>;
    openRunFolder(runId: string): Promise<boolean>;
  };
}
