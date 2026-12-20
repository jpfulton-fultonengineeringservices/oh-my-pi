import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import { cfgTaskCrossInstance } from "../task/settings";
import type * as MeshApi from "./mesh-api";
import type * as MeshLink from "./mesh-link";

let mesh: MeshLink.AgentMesh | undefined;

/** The active mesh link, if the interactive or RPC session enabled cross-instance messaging. */
export function agentMesh(): MeshLink.AgentMesh | undefined {
	return mesh;
}

/** Join or leave the room as the interactive or RPC `session`'s cross-instance setting changes. */
export function bindAgentMesh(projectDir: string, settings: Settings, session: AgentSession): () => void {
	const apply = (enabled: boolean) => {
		if (enabled) {
			if (!mesh) {
				// An initially enabled mesh must be visible before bindAgentMesh returns.
				const { AgentMesh }: typeof MeshLink = require("./mesh-link");
				mesh = new AgentMesh(projectDir, session);
				// A `setName` that arrived before the mesh existed applies now.
				const { takeMeshCrossHost, takeMeshNameAlias }: typeof MeshApi = require("./mesh-api");
				const pendingName = takeMeshNameAlias();
				if (pendingName !== undefined) mesh.setName(pendingName);
				// A cross-host relay config that arrived before the mesh existed applies now.
				const pendingCrossHost = takeMeshCrossHost();
				if (pendingCrossHost) mesh.setCrossHost(pendingCrossHost);
			}
		} else {
			const previous = mesh;
			mesh = undefined;
			previous?.stop();
		}
	};
	const unlisten = cfgTaskCrossInstance.listen(settings, apply);
	apply(cfgTaskCrossInstance.get(settings));
	return () => {
		unlisten();
		apply(false);
	};
}
