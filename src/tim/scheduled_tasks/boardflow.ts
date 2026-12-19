import { BoardflowApi } from '../../common/boardflow/api.js';
import { getBoardflowCredentials } from '../../common/boardflow/credentials.js';

/** The projects and people that a Boardflow proposal can use. */
export interface BoardflowLists {
  projects: Array<{ id: string; name: string; status?: string }>;
  people: Array<{ id: string; name: string }>;
}

export async function hasBoardflowCredentials(projectId: number): Promise<boolean> {
  return (await getBoardflowCredentials(projectId)) !== undefined;
}

/** The API with the credentials of the project. Throws when there are none. */
export async function requireBoardflowApi(projectId: number): Promise<BoardflowApi> {
  const credentials = await getBoardflowCredentials(projectId);
  if (!credentials) {
    throw new Error('Boardflow has no credentials. Set them up, and then try again.');
  }
  return new BoardflowApi(credentials);
}

/** Throws when there are no credentials, or when Boardflow does not answer. */
export async function loadBoardflowLists(projectId: number): Promise<BoardflowLists> {
  const api = await requireBoardflowApi(projectId);
  const [projects, people] = await Promise.all([api.listProjects(), api.listPeople()]);
  return {
    projects: projects.map(({ id, name, status }) => ({ id, name, status })),
    people: people.map((person) => ({ id: person.id, name: person.display_name })),
  };
}
