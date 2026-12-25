import { type ProjectRow, queryClient, trpc } from '@bottega/hub-data/client'
import { isHostedMode } from '@bottega/hub-data/hub-mode'
import { useHostedProjects } from '@bottega/hub-data/use-projects'
import { Badge } from '@bottega/hub-ui/badge'
import { Button } from '@bottega/hub-ui/button'
import { Checkbox } from '@bottega/hub-ui/checkbox'
import { Collection, type CollectionColumn } from '@bottega/hub-ui/collection'
import { Dialog } from '@bottega/hub-ui/dialog'
import { PHONE_QUERY, useMediaQuery } from '@bottega/hub-ui/dom/use-media-query'
import { EmptyState } from '@bottega/hub-ui/empty-state'
import { ErrorState } from '@bottega/hub-ui/error-state'
import { Input } from '@bottega/hub-ui/field/input'
import { PageHeader } from '@bottega/hub-ui/page-header'
import { toast } from '@bottega/hub-ui/toast'
import { HostedProjects } from '@bottega/hub-views/projects'
import { useMutation, useQuery } from '@tanstack/react-query'
import { createFileRoute, Outlet, useNavigate } from '@tanstack/react-router'
import { ChevronRight, FolderGit2, Plus } from 'lucide-react'
import { useState } from 'react'

function TrackerState({ project }: { project: ProjectRow }) {
  const status = project.trackerStatus
  if (status.state === 'not-configured') {
    return <Badge>not configured</Badge>
  }
  if (status.state === 'unusable') {
    return (
      <div>
        <Badge tone="error">unusable</Badge>
        <div data-tone="error" className="mt-1 max-w-xs text-label text-status-text">
          {status.error}
        </div>
      </div>
    )
  }
  return (
    <div>
      <Badge tone="success">configured</Badge> <span>{status.label}</span>
    </div>
  )
}

function worktreeMode(settings: ProjectRow['settings']) {
  const worktree = settings.worktree
  if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return 'neither'
  const value = worktree as Record<string, unknown>
  if (typeof value.create === 'string' && value.create) return 'create'
  if (value.recipe && typeof value.recipe === 'object' && !Array.isArray(value.recipe))
    return 'recipe'
  return 'neither'
}

const projectColumns: CollectionColumn<ProjectRow>[] = [
  {
    id: 'name',
    label: 'Name',
    phone: 'title',
    render: (project) => (
      <span className="flex items-center gap-2 font-semibold">
        <FolderGit2 size={14} />
        {project.name}
      </span>
    ),
  },
  { id: 'stack', label: 'Stack', phone: 'line', render: (project) => project.stack ?? '-' },
  {
    id: 'path',
    label: 'Path',
    phone: 'line',
    render: (project) => (
      <span className="block max-w-sm truncate text-text-muted">{project.path}</span>
    ),
  },
  {
    id: 'context',
    label: 'Context',
    phone: 'aside',
    render: (project) =>
      project.settings.managedContext === true ? <Badge tone="success">managed</Badge> : '-',
  },
  {
    id: 'canon',
    label: 'Canon ratio',
    phone: 'more',
    render: (project) => (project.canon ? <Badge>counts</Badge> : '-'),
  },
  {
    id: 'tracker',
    label: 'Tracker',
    phone: 'more',
    render: (project) => <TrackerState project={project} />,
  },
  {
    id: 'worktree',
    label: 'Worktree',
    phone: 'more',
    render: (project) => worktreeMode(project.settings),
  },
  {
    id: 'open',
    label: '',
    render: () => <ChevronRight size={14} className="text-text-muted" />,
  },
]

function useProjects() {
  return useQuery(trpc.project.list.queryOptions())
}

export const Route = createFileRoute('/projects')({ component: ProjectsRoute })

function ProjectsRoute() {
  if (isHostedMode()) return <HostedProjectsRoute />
  return (
    <>
      <ProjectsPage />
      <Outlet />
    </>
  )
}

function HostedProjectsRoute() {
  return <HostedProjects {...useHostedProjects()} />
}

function ProjectsPage() {
  const phone = useMediaQuery(PHONE_QUERY)
  const navigate = useNavigate()
  const projects = useProjects()
  const [adding, setAdding] = useState(false)
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [stack, setStack] = useState('')
  const [canon, setCanon] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const add = useMutation(
    trpc.project.add.mutationOptions({
      onSuccess: async (project) => {
        await queryClient.invalidateQueries({ queryKey: trpc.project.list.queryKey() })
        setAdding(false)
        setPath('')
        setName('')
        setStack('')
        setCanon(true)
        setError(null)
        toast.success(`Added ${project.name}`)
      },
      onError: (cause) => setError(cause.message),
    }),
  )

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    add.mutate({ path, ...(name ? { name } : {}), ...(stack ? { stack } : {}), canon })
  }
  const addProjectAction = (
    <Button variant="primary" size="sm" onClick={() => setAdding(true)}>
      <Plus size={14} />
      Add project
    </Button>
  )
  return (
    <section>
      <PageHeader
        title="Projects"
        subtitle={`${projects.data?.length ?? 0} registered`}
        actions={phone ? undefined : addProjectAction}
      />
      {projects.isPending ? <EmptyState title="Loading projects..." /> : null}
      {projects.error ? (
        <ErrorState title="Could not load projects" message={projects.error.message} />
      ) : null}
      {projects.data ? (
        <Collection
          title="Register"
          count={projects.data.length}
          actions={phone ? addProjectAction : undefined}
          columns={projectColumns}
          rows={projects.data}
          getKey={(project) => project.record_id}
          onOpen={(project) =>
            void navigate({ to: '/projects/$name', params: { name: project.name } })
          }
          empty={{ title: 'No projects are registered.' }}
        />
      ) : null}
      <Dialog
        open={adding}
        onOpenChange={(open) => {
          setAdding(open)
          if (!open) setError(null)
        }}
        title="Add project"
        description="Register a checkout through orch."
      >
        <form className="space-y-4" onSubmit={submit}>
          <label htmlFor="new-project-path" className="block space-y-1">
            <span>Path</span>
            <Input
              id="new-project-path"
              required
              value={path}
              onChange={(event) => setPath(event.target.value)}
            />
          </label>
          <label htmlFor="new-project-name" className="block space-y-1">
            <span>Name</span>
            <Input
              id="new-project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label htmlFor="new-project-stack" className="block space-y-1">
            <span>Stack</span>
            <Input
              id="new-project-stack"
              value={stack}
              onChange={(event) => setStack(event.target.value)}
            />
          </label>
          <label htmlFor="new-project-canon" className="flex items-center gap-2">
            <Checkbox
              id="new-project-canon"
              checked={canon}
              onChange={(event) => setCanon(event.target.checked)}
            />
            Counts toward canon ratio
          </label>
          {error ? (
            <p data-tone="error" className="text-status-text">
              {error}
            </p>
          ) : null}
          <Button variant="primary" type="submit" disabled={add.isPending}>
            <Plus size={14} />
            {add.isPending ? 'Adding...' : 'Add project'}
          </Button>
        </form>
      </Dialog>
    </section>
  )
}
