export function getFilePathFromComponent(component: string): string {
  return component.split(":").slice(1).join(":");
}
