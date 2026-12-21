function (model, index, scm, property, bridgeKey) {
  // Git keeps its full index resource list for committing, counting, and status.
  // Only the original VS Code group's presentation is hidden while the
  // projection contains exactly the same staged paths.
  let logical = index.resourceStates;
  let nativeHide = index.hideWhenEmpty;
  let presentation;
  const groups = [3, 2, 1].map(number => {
    const group = scm.createResourceGroup("stage" + number, "Staged " + number);
    group.hideWhenEmpty = true;
    return group;
  }).reverse();
  const paths = states => states.map(item => item.resourceUri.toString()).sort();
  const show = () => {
    const projected = presentation?.flat();
    const usable = Boolean(projected?.length &&
      JSON.stringify(paths(projected)) === JSON.stringify(paths(logical)));
    if (!usable) {
      groups.forEach(group => { group.resourceStates = []; });
      index.resourceStates = logical;
      index.hideWhenEmpty = nativeHide;
      return;
    }
    const byUri = new Map(logical.map(item => [item.resourceUri.toString(), item]));
    groups.forEach((group, i) => {
      group.resourceStates = presentation[i].map(item => {
        const native = byUri.get(item.resourceUri.toString());
        return {
          ...item,
          command: item.command ?? native.command,
          decorations: { ...native.decorations, ...item.decorations },
        };
      });
    });
    index.hideWhenEmpty = true;
    index.resourceStates = [];
  };
  model[property] = new Proxy(index, {
    get(target, key) {
      if (key === "resourceStates") return logical;
      if (key === "hideWhenEmpty") return nativeHide;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, key, value) {
      if (key === "resourceStates") {
        logical = value;
        show();
        return true;
      }
      if (key === "hideWhenEmpty") {
        nativeHide = value;
        show();
        return true;
      }
      return Reflect.set(target, key, value, target);
    }
  });
  model[bridgeKey] = Object.freeze({
    groups,
    render(value) {
      presentation = Array.isArray(value) && value.length === 3 ? value : undefined;
      show();
    }
  });
}
