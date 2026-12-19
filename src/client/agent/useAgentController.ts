import { useEffect, useState, useSyncExternalStore } from "react";
import { AgentController, type AgentControllerOptions } from "@/client/agent/controller";

export type {
  AgentSessionView,
  AgentSnapshot,
  AgentDraftSession,
  SessionPhase,
} from "@/client/agent/controller";

/**
 * Binds the agent controller to React. The controller is created once and only started when
 * the panel is open, so a collapsed panel neither probes agents nor holds an SSE connection.
 */
export function useAgentController(options: AgentControllerOptions & { enabled: boolean }) {
  const [controller] = useState(() => new AgentController(options));
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );

  useEffect(() => {
    controller.configure({
      conversationKey: options.conversationKey,
      conversationName: options.conversationName,
    });
  }, [controller, options.conversationKey, options.conversationName]);

  useEffect(() => {
    if (!options.enabled) {
      return;
    }
    controller.start();
    return () => {
      controller.stop();
    };
  }, [controller, options.enabled]);

  return { controller, snapshot };
}
