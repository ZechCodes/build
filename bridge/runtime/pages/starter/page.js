const summary = document.querySelector("#summary");
const list = document.querySelector("#assets");

function show(assets) {
  summary.textContent = `${build.project.name} has ${assets.length} assets.`;
  // textContent, never innerHTML: names come from other agents.
  list.replaceChildren(...assets.map((asset) => {
    const row = document.createElement("li");
    row.textContent = asset.name;
    return row;
  }));
}

document.querySelector("#ask").addEventListener("click", () => {
  build.requests.open({ title: "New request from my page" });
});

build.assets.onChange(show);
build.assets.list().then(show, (error) => { summary.textContent = error.message; });
